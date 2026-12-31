/**
 * Exits: full or partial close and change of stop or target, as the user decides them. The close goes through the
 * halt, a `sell` order tracked in `orders` and the Risk Gate, which can only block. A partial sell of the
 * Portfolio Manager is sent from here too.
 */
import { createHash, randomUUID } from "node:crypto";

import type { CloseResult } from "../brokers/types.ts";
import { Decimal, dec } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import {
  getOrder, getTrade, insertOrder, insertOrderEvent, updateOrderStatus, type TradeRow,
} from "../storage/office/orders.ts";
import { parseDraftJson, roundToCents } from "./order-draft.ts";
import { moveOrder, nowText, type OrderFlow, type RiskContext } from "./order-types.ts";
import { checkRiskPerTrade, evaluateRiskGate, HALT_REASON, type RiskGateResult } from "./risk-gate.ts";
import { isHalted } from "./system-halt.ts";
import { recordExitFill, recordPartialExit, setExitLevels } from "./trade-exits.ts";

const log = logger("execution.position-exits");

export type CloseInput = {
  qty: Decimal | null; // null closes all that is left
  orderType: "market" | "limit";
  limitPrice: Decimal | null;
  price: Decimal; // current price
  context: RiskContext;
};
export type LevelsInput = { stop: Decimal | null; target: Decimal | null; price: Decimal; context: RiskContext };
export type ExitResult = { ok: boolean; data: Record<string, unknown>; reasons: string[] };

/** How many shares of the trade are still open. */
export const sharesLeft = (trade: TradeRow): Decimal => dec(trade.qty).minus(dec(trade.closed_qty || 0));
/** The price as an exact decimal, or null when there is none. */
const priceOrNull = (value: number | null): Decimal | null => (value ? dec(value) : null);

/** Runs a gate check; one that cannot be judged blocks. */
function judge(check: () => RiskGateResult): RiskGateResult {
  try {
    return check();
  } catch (error) {
    log.warning(`Risk Gate could not judge the exit: ${errorText(error)}`);
    return { allowed: false, reasons: [errorText(error)] };
  }
}

/** What a close would do, and whether the Risk Gate allows it; changes nothing. */
export function previewClose(flow: OrderFlow, trade: TradeRow, input: CloseInput) {
  const { orderType, limitPrice, context } = input;
  const remaining = sharesLeft(trade);
  const qty = input.qty ?? remaining;
  const reference = orderType === "limit" && limitPrice && !limitPrice.isZero() ? limitPrice : input.price;
  const { ticker } = trade;

  let gate: RiskGateResult = { allowed: false, reasons: ["Quantity must be positive"] };
  if (qty.gt(0)) {
    const order = {
      symbol: ticker, side: "sell" as const, quantity: qty, entry: reference, stop: reference,
      takeProfit: reference, sector: context.portfolio.sectorMap.get(ticker) ?? "",
    };
    const portfolio = {
      ...context.portfolio,
      positionQuantities: new Map(context.portfolio.positionQuantities).set(ticker, remaining),
    };
    const conditions = { ...context.conditions, halted: isHalted(flow.db) };
    gate = judge(() => evaluateRiskGate(order, portfolio, context.limits, conditions));
  }
  if (qty.gt(remaining)) {
    const reasons = gate.reasons.length ? gate.reasons : [`Quantity ${qty} exceeds the residual ${remaining}`];
    gate = { allowed: false, reasons };
  }
  return {
    ticker,
    qty: qty.toNumber(),
    qty_remaining_after: Decimal.max(remaining.minus(qty), 0).toNumber(),
    order_type: orderType,
    limit_price: limitPrice?.toNumber() ?? null,
    reference_price: reference.toNumber(),
    estimated_value: qty.times(reference).toNumber(),
    estimated_realized_pnl: reference.minus(trade.entry_price).times(qty).toNumber(),
    closes_position: qty.gte(remaining),
    risk_gate: { allowed: gate.allowed, reasons: gate.reasons },
  };
}

/**
 * Sells all or part of a position and protects the rest. The order row is written before the broker is called;
 * a failure leaves it "submitting" for the sync to reconcile. The caller holds the lock.
 */
export async function closePosition(
  flow: OrderFlow, stale: TradeRow, input: CloseInput, actor: string,
): Promise<ExitResult> {
  const { db } = flow;
  if (isHalted(db)) return { ok: false, data: {}, reasons: [HALT_REASON] };
  const trade = getTrade(db, stale.id); // it may have closed while waiting for the lock
  if (!trade || trade.closed_ts !== null) {
    return { ok: false, data: {}, reasons: [`No open trade for ${stale.ticker}`] };
  }
  const preview = previewClose(flow, trade, input);
  if (!preview.risk_gate.allowed) return { ok: false, data: preview, reasons: preview.risk_gate.reasons };

  const { ticker } = trade;
  const { orderType, limitPrice } = input;
  const qty = dec(preview.qty);
  const notional = qty.times(preview.reference_price);
  // Keys in alphabetical order: the hash is computed on this text.
  const draft = {
    actor, entry: String(preview.reference_price), kind: "manual_close", notional: notional.toString(),
    order_type: orderType, quantity: qty.toString(), risk_amount: null, risk_reward: null, side: "sell",
    stop: null, symbol: ticker, take_profit: null,
  };
  const hash = createHash("sha256").update(JSON.stringify(draft)).digest("hex");
  const suffix = randomUUID().replaceAll("-", "").slice(0, 6);
  const clientOrderId = `close-${ticker.toLowerCase()}-${hash.slice(0, 8)}-${suffix}`;
  /** Writes an event about an order to the event log. */
  const emit = (type: string, orderId: number, payload: object) =>
    db.eventLog?.append({ type, subject: `order:${orderId}`, payload, actor });

  const orderId = db.transaction(() => {
    const id = insertOrder(db, {
      ticker, side: "sell", draft, draftHash: hash, approvalStatus: "approved", clientOrderId,
      status: "submitting", createdTs: nowText(flow),
    });
    insertOrderEvent(db, { orderId: id, event: "created", detail: { approval_status: "approved", actor } });
    emit("order.created", id, {
      order_id: id, ticker, side: "sell", status: "submitting", client_order_id: clientOrderId,
    });
    return id;
  });

  const sent = await sendClose(flow, trade, orderId, { qty, orderType, limitPrice, target: priceOrNull(trade.target_price) });
  if (!sent.ok) return { ok: false, data: { ...preview, order_id: orderId }, reasons: [`Broker error: ${sent.error}`] };

  const order = {
    order_id: orderId, client_order_id: clientOrderId, broker_order_id: sent.brokerOrderId,
    status: sent.status, side: "sell", order_type: orderType, qty: qty.toNumber(),
  };
  return { ok: true, data: { ...preview, order }, reasons: [] };
}

export type SentClose =
  | { ok: true; status: string; brokerOrderId: string | null }
  | { ok: false; status: "submitting" | "rejected"; error: string };

/**
 * Sells shares of a trade for an order stored as "submitting", and protects the rest with the stop of the trade
 * and `target`. The outcome of a failure is unknown: the order stays "submitting" for the sync to reconcile.
 */
export async function sendClose(
  flow: OrderFlow, trade: TradeRow, orderId: number,
  sale: { qty: Decimal; orderType: "market" | "limit"; limitPrice: Decimal | null; target: Decimal | null },
): Promise<SentClose> {
  const { db, broker } = flow;
  const { ticker } = trade;
  const { qty } = sale;
  const remaining = sharesLeft(trade);
  const row = getOrder(db, orderId)!;
  let result: CloseResult;
  try {
    result = await broker.closePosition({
      client_order_id: row.client_order_id,
      symbol: ticker,
      qty,
      order_type: sale.orderType,
      limit_price: sale.limitPrice,
      bracket_order_id: getOrder(db, trade.entry_order_id)?.broker_order_id ?? null,
      residual_qty: remaining.minus(qty),
      residual_stop: trade.stop_price ? roundToCents(trade.stop_price) : null,
      residual_target: sale.target ? roundToCents(sale.target) : null,
    });
  } catch (error) {
    log.error(`Broker close_position failed for ${ticker}`, error);
    insertOrderEvent(db, { orderId, event: "broker_error", detail: { error: errorText(error) } });
    return { ok: false, status: "submitting", error: errorText(error) };
  }

  const { status, broker_order_id: brokerOrderId } = result;
  const refused = status === "rejected" ? result.reason || "refused by the broker" : null;
  db.transaction(() => {
    moveOrder(db, orderId, "submitting", status, brokerOrderId);
    insertOrderEvent(db, refused === null
      ? { orderId, event: "submitted", detail: { broker_order_id: brokerOrderId } }
      : { orderId, event: "broker_error", detail: { error: refused, rejected: true } });
    db.eventLog?.append({
      type: "order.status_changed",
      subject: `order:${orderId}`,
      payload: { order_id: orderId, status, broker_order_id: brokerOrderId, event: refused === null ? "submitted" : "rejected" },
      actor: parseDraftJson(row.draft_json).actor ?? "order_flow",
    });
    if (result.residual_order_id) {
      updateOrderStatus(db, {
        orderId: trade.entry_order_id, status: "filled", brokerOrderId: result.residual_order_id,
      });
    }
    if (status !== "filled" || result.fill_price === null) return;
    const filledQty = result.filled_qty && !result.filled_qty.isZero() ? result.filled_qty : qty;
    insertOrderEvent(db, {
      orderId, event: "exit_recorded", detail: { price: result.fill_price.toString(), qty: filledQty.toString() },
    });
    if (filledQty.gte(remaining)) {
      recordExitFill(flow.trades, { tradeId: trade.id, exitPrice: result.fill_price, exitReason: "pm_sell" });
    } else {
      recordPartialExit(flow.trades, trade.id, filledQty, result.fill_price);
    }
  });
  if (refused !== null) return { ok: false, status: "rejected", error: refused };
  return { ok: true, status, brokerOrderId };
}

/** What a change of stop or target would do, and whether it is allowed; changes nothing. */
export function previewLevels(flow: OrderFlow, trade: TradeRow, input: LevelsInput) {
  const { stop, target, price, context } = input;
  const remaining = sharesLeft(trade);
  const currentStop = priceOrNull(trade.stop_price);
  const currentTarget = priceOrNull(trade.target_price);
  const reasons: string[] = [];
  if (!stop && !target) reasons.push("Specify at least one of stop_price and target_price");
  if (stop && !(stop.gt(0) && stop.lt(price))) {
    reasons.push(`The stop ${stop} must be positive and below the current price ${price}`);
  }
  if (target && target.lte(price)) reasons.push(`The target ${target} must be above the current price ${price}`);
  const newStop = stop ?? currentStop;
  const newTarget = target ?? currentTarget;
  if (newStop && newTarget && newStop.gte(newTarget)) reasons.push("The stop must stay below the target");
  const widening = Boolean(stop && currentStop && stop.lt(currentStop));
  // A halt blocks what adds risk; tightening the stop stays allowed (it only protects).
  if (widening && isHalted(flow.db)) reasons.push(`${HALT_REASON}: widening the stop increases risk`);
  if (widening && !reasons.length) {
    const order = {
      symbol: trade.ticker, side: "buy" as const, quantity: remaining, entry: price, stop: stop!,
      takeProfit: newTarget ?? price.times(2), sector: context.portfolio.sectorMap.get(trade.ticker) ?? "",
    };
    reasons.push(...judge(() => checkRiskPerTrade(order, context.portfolio, context.limits)).reasons);
  }
  /** The money lost if the price falls to this stop level, or null without a level. */
  const openRisk = (level: Decimal | null) =>
    level ? Decimal.max(price.minus(level), 0).times(remaining).toNumber() : null;
  const risk = openRisk(newStop);
  return {
    ticker: trade.ticker,
    stop_price: newStop?.toNumber() ?? null,
    target_price: newTarget?.toNumber() ?? null,
    previous_stop_price: currentStop?.toNumber() ?? null,
    previous_target_price: currentTarget?.toNumber() ?? null,
    widening_stop: widening,
    tightening_stop: Boolean(stop && currentStop && stop.gt(currentStop)),
    open_risk_before: openRisk(currentStop),
    open_risk: risk,
    open_risk_fraction: risk === null ? null : dec(risk).div(context.portfolio.equity).toNumber(),
    risk_gate: { allowed: !reasons.length, reasons },
  };
}

/** Changes the stop or target of a position, broker first. The caller holds the lock. */
export async function changeLevels(
  flow: OrderFlow, stale: TradeRow, input: LevelsInput, actor: string,
): Promise<ExitResult> {
  const trade = getTrade(flow.db, stale.id) ?? stale;
  const preview = previewLevels(flow, trade, input);
  if (!preview.risk_gate.allowed) return { ok: false, data: preview, reasons: preview.risk_gate.reasons };
  try {
    const levels = await setExitLevels(flow.trades, trade.ticker, { stop: input.stop, target: input.target, actor });
    return { ok: true, data: { ...preview, ...levels }, reasons: [] };
  } catch (error) {
    log.error(`modify_exit failed for ${trade.ticker}`, error);
    return { ok: false, data: preview, reasons: [`Broker error: ${errorText(error)}`] };
  }
}
