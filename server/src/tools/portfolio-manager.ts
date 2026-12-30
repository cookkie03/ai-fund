/** The tools of the Portfolio Manager, who alone decides proposals and accepts order drafts. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { toIso } from "../clock.ts";
import { clampScheduleDate, nextSessionDay } from "../scheduling/tasks.ts";
import { appendMessage, getOrCreateChat } from "../storage/office/agents.ts";
import { enqueueScheduledTask } from "../storage/office/cycles.ts";
import { setTickerState, writeDossierSection } from "../storage/office/tickers.ts";
import { nowIso, parseWhen, tickerState } from "./context.ts";
import type { Caller, TickerState, ToolContext } from "./context.ts";
import {
  currentDraft, deferredBuyEntry, readDraftMarket, tryRecomputeDraft, type DraftMarket,
} from "./drafting.ts";
import { defineTool } from "./tool.ts";

const decisionInput = z.object({
  proposal_id: z.int().positive(),
  action: z.enum(["accept", "defer", "reject", "ask"]),
  reason: z.string().min(1).max(10000),
  when: z.string().nullable().default(null),
  sell_quantity: z.int().positive().nullable().default(null)
    .describe("Accepting a sell: shares to sell now at market; empty sells the whole position at the draft price"),
});

const STATUS = { accept: "accepted", defer: "deferred", reject: "rejected", ask: "asked" } as const;
const DOSSIER_STATUS = { accept: "approved", defer: "monitoring", reject: "declined", ask: "analyzing" } as const;

/** The date of the next check of a ticker: at least the session after the one open now, or next. */
function checkDate(context: ToolContext, requested: Date): string {
  const now = context.clock();
  return toIso(clampScheduleDate(
    requested, now, context.minTradingDays, context.maxTradingDays, context.calendar,
    nextSessionDay(now, context.calendar),
  ));
}

/** Decides a pending proposal; used by the Portfolio Manager and by the cockpit. */
export async function decideProposal(
  context: ToolContext, decision: z.input<typeof decisionInput>, actor: string,
): Promise<{ id: number; status: string; draft_error?: string }> {
  const { db } = context;
  const { proposal_id: id, action, when, sell_quantity: sellQuantity = null } = decision;
  const reason = decision.reason.trim();
  if (!(action in STATUS)) throw new Error("Unknown proposal action");
  if (!reason) throw new Error("Decision reason is required");

  let scheduled = "";
  if (action === "defer") {
    if (!when) throw new Error("Defer requires a future check date");
    const requested = parseWhen(when);
    if (!requested) throw new Error(`Invalid ISO datetime format for 'when': ${when}`);
    if (!requested.hasZone) throw new Error("Check date must include a timezone");
    if (requested.date <= context.clock()) throw new Error("Check date must be in the future");
    scheduled = checkDate(context, requested.date);
  }
  const { entry = null, draft_error } = action === "defer" ? await deferredBuyEntry(context, id) : {};
  const now = nowIso(context);
  const status = STATUS[action];

  db.transaction(() => {
    const row = db.get("SELECT * FROM proposals WHERE id = ?", id);
    if (!row || row.status !== "pending") throw new Error("Proposal is not pending");
    if (action === "accept" && row.direction !== "buy" && row.direction !== "sell") {
      throw new Error("Only buy or sell proposals can be accepted");
    }
    if (sellQuantity !== null) {
      if (action !== "accept" || row.direction !== "sell") throw new Error("sell_quantity is only for accepting a sell");
      const state = tickerState(db, row.ticker);
      state.partial_sell = { proposal_id: id, quantity: sellQuantity };
      setTickerState(db, { ticker: row.ticker, state, updatedTs: now });
    }
    db.run(
      "UPDATE proposals SET status=?, decided_ts=?, decided_by=?, decision_reason=?, proposed_entry=? " +
        "WHERE id=? AND status='pending'",
      status, now, actor, reason, entry, id,
    );
    const ticker: string = row.ticker;
    if (action === "defer") {
      enqueueScheduledTask(db, {
        agent: "portfolio_manager", chat: ticker, whenTs: scheduled, source: "agent", reason, data: { ticker },
      });
    }
    if (action === "ask") {
      const chatId = getOrCreateChat(db, row.agent, ticker);
      appendMessage(db, { chatId, author: actor, text: reason, cycleId: row.cycle_id, ts: now });
    }
    /** Saves one section of the ticker's dossier. */
    const write = (section: string, value: unknown) =>
      writeDossierSection(db, { ticker, section, value, author: actor, ts: now });
    write("status", DOSSIER_STATUS[action]);
    const previous = db.get<{ document_json: string }>(
      "SELECT document_json FROM dossier_versions WHERE ticker=? ORDER BY version DESC LIMIT 1", ticker,
    );
    const earlier = previous ? (JSON.parse(previous.document_json).proposal ?? {}) : {};
    write("proposal", { ...earlier, id, status, submitted_ts: row.submitted_ts });
    write("decisions", { ts: now, actor, action, reason, cycle_id: row.cycle_id });
    db.eventLog?.append({
      type: "proposal.decided",
      subject: `proposal:${id}`,
      payload: { id, ticker, action, status },
      actor,
    });
  });
  return { id, status, ...(draft_error ? { draft_error } : {}) };
}

/** Throws unless the ticker has a scheduled check still to come. */
function requireFutureCheck(context: ToolContext, symbol: string): void {
  const pending = context.db.get(
    "SELECT id FROM scheduled_tasks WHERE (UPPER(chat) = ? OR UPPER(data_json) LIKE ?) " +
      "AND status = 'pending' AND when_ts > ? LIMIT 1",
    symbol, `%${symbol}%`, nowIso(context),
  );
  if (!pending) {
    throw new Error(`PM decision on ${symbol} requires a future scheduled task. Call schedule_next_check first.`);
  }
}

/** The Portfolio Manager's own tools. */
export function portfolioManagerTools(context: ToolContext, { agentName, cycleId }: Caller): ToolSpec[] {
  const { db, broker } = context;

  /** Writes the decision of a ticker in its state and returns the state. */
  function decide(
    symbol: string, action: string, reason: string, status: string, change: (state: TickerState) => void = () => {},
  ) {
    const state = tickerState(db, symbol);
    state.decision = { action, reason, decided_ts: nowIso(context), status };
    change(state);
    setTickerState(db, { ticker: symbol, state, updatedTs: nowIso(context) });
    return state;
  }

  return [
    defineTool({
      name: "read_proposals",
      description: "Read open portfolio proposals.",
      input: z.object({
        status: z.string().nullable().default("pending"),
        ticker: z.string().nullable().default(null),
        limit: z.int().min(1).max(500).default(50),
      }),
      execute: ({ status, ticker, limit }) => {
        const symbol = ticker ? ticker.toUpperCase().trim() : null;
        return db.all(
          "SELECT * FROM proposals WHERE (? IS NULL OR status=?) AND (? IS NULL OR ticker=?) ORDER BY id DESC LIMIT ?",
          status, status, symbol, symbol, limit,
        );
      },
    }),
    defineTool({
      name: "decide_proposal",
      description: "Decide a pending ticker proposal.",
      input: decisionInput,
      execute: (decision) => {
        const row = db.get("SELECT cycle_id FROM proposals WHERE id = ?", decision.proposal_id);
        if (decision.action === "accept" && (cycleId === null || !row || row.cycle_id !== cycleId)) {
          throw new Error("Accept requires the proposal's active supervised cycle");
        }
        return decideProposal(context, decision, agentName);
      },
    }),
    defineTool({
      name: "read_draft",
      description: "Read the current computed order draft for a ticker.",
      input: z.object({ ticker: z.string().describe("Ticker symbol") }),
      execute: ({ ticker }) => currentDraft(context, ticker.toUpperCase().trim()),
    }),
    defineTool({
      name: "schedule_next_check",
      description: "Schedule the mandatory future check task on a ticker before deciding.",
      input: z.object({
        ticker: z.string().describe("Ticker symbol"),
        when: z.string().describe("Target UTC datetime in ISO 8601 format"),
        note: z.string().default("").describe("Reason or note for next check"),
      }),
      execute: ({ ticker, when, note }) => {
        const symbol = ticker.toUpperCase().trim();
        const requested = parseWhen(when);
        if (!requested) throw new Error(`Invalid ISO datetime format for 'when': ${when}`);
        const scheduled = checkDate(context, requested.date);
        const id = enqueueScheduledTask(db, {
          agent: agentName, chat: symbol, whenTs: scheduled, source: "agent",
          reason: note.trim() || `Next check on ${symbol}`, data: { ticker: symbol },
        });
        return { status: "scheduled", task_id: id, ticker: symbol, when: scheduled, note };
      },
    }),
    defineTool({
      name: "accept_order",
      description:
        "Accept an order draft for execution (records decision and intent; " +
        "requires a future scheduled check task; does not submit orders to broker).",
      input: z.object({
        ticker: z.string().describe("Ticker symbol"),
        action: z.enum(["buy", "sell"]).describe("Order action: buy, or sell on an open position"),
        reason: z.string().describe("Detailed rationale for the decision"),
        quantity: z.int().positive().nullable().default(null)
          .describe("Sells only: shares to sell now at market; empty sells the whole position at the draft price"),
      }),
      execute: async ({ ticker, action, reason, quantity }) => {
        const symbol = ticker.toUpperCase().trim();
        requireFutureCheck(context, symbol);
        if (action === "buy" && quantity !== null) throw new Error("quantity is only for a sell");
        let market: DraftMarket | null = null;
        if (action === "sell") {
          const positions = await broker.getPositions();
          if (!positions.some((position) => position.symbol.toUpperCase() === symbol)) {
            throw new Error(`Cannot accept sell order: no open position found for ${symbol}`);
          }
          market = await readDraftMarket(context, symbol);
          requireFutureCheck(context, symbol); // the broker answered later: look again
        }
        const state = decide(symbol, action, reason.trim(), "accepted", (changed) => {
          if (!market) return;
          changed.decision.quantity = quantity;
          delete changed.draft; // it may be for another quantity
          tryRecomputeDraft(context, symbol, changed, market);
        });
        return { status: "accepted", ticker: symbol, action, reason: reason.trim(), draft: state.draft ?? null };
      },
    }),
    defineTool({
      name: "defer",
      description: "Defer decision on a ticker to the next scheduled check (requires a future scheduled check task).",
      input: z.object({
        ticker: z.string().describe("Ticker symbol"),
        reason: z.string().describe("Reason for deferring decision"),
      }),
      execute: ({ ticker, reason }) => {
        const symbol = ticker.toUpperCase().trim();
        requireFutureCheck(context, symbol);
        decide(symbol, "defer", reason.trim(), "deferred");
        return { status: "deferred", ticker: symbol, reason: reason.trim() };
      },
    }),
  ];
}
