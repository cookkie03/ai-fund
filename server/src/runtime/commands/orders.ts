/** The user's commands on orders, positions, the halt and the risk limits. */
import { z } from "zod";
import { dec } from "../../decimal.ts";
import {
  approveOrder, changeExitLevels, closeTradePosition, haltTrading, rejectOrder, resumeTrading,
} from "../../execution/order-flow.ts";
import { roundToCents } from "../../execution/order-draft.ts";
import type { OrderFlow, RiskContext } from "../../execution/order-types.ts";
import { previewClose, previewLevels } from "../../execution/position-exits.ts";
import { LimitsValidationError, updateRiskLimits } from "../../execution/risk-limits.ts";
import { haltSystem, isHalted, resumeSystem } from "../../execution/system-halt.ts";
import { logger } from "../../log.ts";
import { getOrder, type TradeRow } from "../../storage/office/orders.ts";
import { readRiskContext } from "../../workflows/cycle-decisions.ts";
import { currentPrice } from "../portfolio.ts";
import type { CommandResult } from "../types.ts";
import { syncPortfolio } from "./portfolio-sync.ts";
import {
  done, external, local, NO_BROKER, refused, type CommandContext, type CommandTable,
} from "./types.ts";

const log = logger("runtime.commands");

const confirmed = z.literal(true);
const price = z.number().nullish();
const HALTED_PREVIEW = { allowed: false, reasons: ["System is halted: all order submissions blocked"] };

const approve = external(
  "ApproveOrder",
  z.strictObject({ order_id: z.int(), confirm: confirmed }),
  async (context, input) => {
    const { office } = context;
    if (!office) return refused(NO_BROKER);
    const order = getOrder(context.db, input.order_id);
    // Only a pending order is judged again; for any other the flow itself refuses.
    const fresh = order?.approval_status === "pending"
      ? await readRiskContext(office, order.ticker)
      : undefined;
    const { status, reasons } = await approveOrder(office.flow, input.order_id, { context: fresh });
    const order_id = input.order_id;
    return ["submitted", "filled", "approved"].includes(status)
      ? done({ order_id, status, reasons })
      : refused(reasons, { order_id, status });
  },
);

const reject = external(
  "RejectOrder",
  z.strictObject({ order_id: z.int(), reason: z.string() }),
  async (context, input) => {
    if (!context.office) return refused(NO_BROKER);
    const { status, reasons } = await rejectOrder(context.office.flow, input.order_id, input.reason);
    return done({ order_id: input.order_id, status, reasons });
  },
);

const halt = external(
  "Halt",
  z.strictObject({ cancel_open: z.boolean().default(true), confirm: confirmed }),
  async (context, input) => {
    // The halt works without a broker too: there is then nothing to cancel.
    if (context.office) await haltTrading(context.office.flow, input.cancel_open);
    else await haltSystem(context.db, { cancelOpen: input.cancel_open });
    return done({ halted: true, cancel_open: input.cancel_open });
  },
);

const resume = local("Resume", z.strictObject({ confirm: confirmed }), (context) => {
  if (context.office) resumeTrading(context.office.flow);
  else resumeSystem(context.db);
  return done({ halted: false });
});

const reconcile = external("ReconcileBroker", z.strictObject({}), async (context, _input, { actor }) => {
  if (!context.office) return refused(NO_BROKER);
  return done(await syncPortfolio(context, context.office.flow, actor));
});

const updateLimits = local(
  "UpdateRiskLimits",
  z.strictObject({ limits: z.record(z.string(), z.unknown()), reason: z.string(), confirm: confirmed }),
  (context, input, { actor }) => {
    try {
      const saved = updateRiskLimits(context.db, context.settings().limits, input.limits, input.reason, actor);
      const { version, limits, updated_ts, updated_by } = saved;
      return done({ version, limits, updated_ts, updated_by });
    } catch (error) {
      if (!(error instanceof LimitsValidationError)) throw error;
      log.warning(`Risk limits refused: ${error.reasons.join("; ")}`);
      return refused(error.reasons);
    }
  },
);

/** The open trade of a ticker and the price it is judged at. */
function openTrade(context: CommandContext, ticker: string): { trade: TradeRow; price: number } | null {
  const symbol = ticker.toUpperCase().trim();
  const trade = context.db.get<TradeRow>(
    "SELECT * FROM trades WHERE ticker = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1", symbol,
  );
  if (!trade) return null;
  return { trade, price: currentPrice(context.db, symbol) || trade.entry_price };
}

/** A price typed by the user, in cents: the broker refuses more decimals. */
const typedPrice = (value: number | null | undefined) => (value == null ? null : roundToCents(value));

/** Finds the open position of a ticker and the Risk Gate context, then runs `work`. */
async function onPosition<R extends CommandResult>(
  context: CommandContext,
  ticker: string,
  work: (flow: OrderFlow, open: NonNullable<ReturnType<typeof openTrade>>,
    gate: RiskContext) => Promise<R> | R,
) {
  const open = openTrade(context, ticker);
  if (!open) return refused(`No open position on ${ticker.toUpperCase()}`);
  const { office } = context;
  if (!office) return refused(NO_BROKER);
  return work(office.flow, open, await readRiskContext(office, null));
}

/** Whether the input may run: a preview, or a confirmed change. */
const needsConfirm = (input: { dry_run: boolean; confirm: boolean }) => input.dry_run || input.confirm;

const closePosition = external(
  "ClosePosition",
  z.strictObject({
    ticker: z.string(),
    qty: z.number().positive("qty must be positive").nullish(),
    order_type: z.enum(["market", "limit"]).default("market"),
    limit_price: price,
    dry_run: z.boolean().default(false),
    confirm: z.boolean().default(false),
    reason: z.string().nullish(), // kept in the event that records the command
  })
    .refine((input) => input.order_type !== "limit" || (input.limit_price ?? 0) > 0, {
      message: "limit_price is required for limit orders",
    })
    .refine(needsConfirm, { message: "confirm must be true" }),
  (context, input, { actor }) =>
    onPosition(context, input.ticker, async (flow, open, gate) => {
      const close = {
        qty: input.qty == null ? null : dec(input.qty),
        orderType: input.order_type,
        limitPrice: typedPrice(input.limit_price),
        price: dec(open.price),
        context: gate,
      };
      if (!input.dry_run) return closeTradePosition(flow, open.trade, close, actor);
      const preview = previewClose(flow, open.trade, close);
      if (isHalted(context.db)) preview.risk_gate = HALTED_PREVIEW;
      return done({ dry_run: true, ...preview });
    }),
);

const modifyExit = external(
  "ModifyExit",
  z.strictObject({
    ticker: z.string(),
    stop_price: price,
    target_price: price,
    dry_run: z.boolean().default(false),
    confirm: z.boolean().default(false),
    reason: z.string().nullish(), // kept in the event that records the command
  })
    .refine((input) => input.stop_price != null || input.target_price != null, {
      message: "stop_price or target_price is required",
    })
    .refine(needsConfirm, { message: "confirm must be true" }),
  (context, input, { actor }) =>
    onPosition(context, input.ticker, async (flow, open, gate) => {
      const levels = {
        stop: typedPrice(input.stop_price),
        target: typedPrice(input.target_price),
        price: dec(open.price),
        context: gate,
      };
      if (!input.dry_run) return changeExitLevels(flow, open.trade, levels, actor);
      return done({ dry_run: true, ...previewLevels(flow, open.trade, levels) });
    }),
);

export const orderCommands = {
  approve_order: approve,
  reject_order: reject,
  halt,
  resume,
  reconcile_broker: reconcile,
  update_risk_limits: updateLimits,
  close_position: closePosition,
  modify_exit: modifyExit,
} satisfies CommandTable;
