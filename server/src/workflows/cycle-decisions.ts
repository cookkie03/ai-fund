/** What follows a decision: the next check of the ticker, the order of an accepted draft and the verdict on it. */
import { toIso } from "../clock.ts";
import { earningsFields } from "../execution/earnings-embargo.ts";
import { orderDraft } from "../execution/order-draft.ts";
import { submitAcceptedOrder } from "../execution/order-flow.ts";
import { outcome, type Outcome, type RiskContext } from "../execution/order-types.ts";
import { readGatePortfolio } from "../execution/risk-gate.ts";
import { activeGateLimits } from "../execution/risk-limits.ts";
import { isHalted } from "../execution/system-halt.ts";
import { errorText, logger } from "../log.ts";
import { addTradingDays, clampScheduleDate, marketDay, nextSessionDay } from "../scheduling/tasks.ts";
import { enqueueScheduledTask, ensureNextCheckTask } from "../storage/office/cycles.ts";
import { getTickerState, parseStateJson, writeDossierSection } from "../storage/office/tickers.ts";
import { addInbox } from "../storage/office/versions.ts";
import { parseWhen, type ToolContext } from "../tools/context.ts";
import { currentDraft } from "../tools/drafting.ts";
import { nowText, toolContextFor, type Office } from "./context.ts";

const log = logger("workflows.cycle-decisions");

/** One ticker cycle being run; `corruptReported` keeps the Inbox to one warning about the state. */
export type CycleRef = { office: Office; ticker: string; cycleId: number; corruptReported?: boolean };

/**
 * The ticker's state document, or null when absent or unreadable. An unreadable one is reported once per cycle
 * and then treated as empty (no decision, no thesis).
 */
export function tickerStateOf(cycle: CycleRef): Record<string, any> | null {
  const { office, ticker } = cycle;
  const row = getTickerState(office.db, ticker);
  if (!row?.state_json) return null;
  try {
    const state = parseStateJson(row);
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
  } catch (error) {
    if (!cycle.corruptReported) {
      cycle.corruptReported = true;
      log.error(`State of ${ticker} is unreadable`, error);
      addInbox(office.db, {
        kind: "ticker_state_corrupt",
        text: `The saved state of ${ticker} is unreadable (${errorText(error)}); this cycle treats it as empty.`,
        ts: nowText(office),
      });
    }
    return null;
  }
}

/** Whether the Portfolio Manager has accepted or deferred in this cycle. */
export function portfolioManagerDecided(cycle: CycleRef): boolean {
  const decision = tickerStateOf(cycle)?.decision;
  return ["accepted", "deferred"].includes(decision?.status);
}

/** The check date written in the thesis, clamped to the allowed trading days; false when there is none. */
function scheduleFromThesis(cycle: CycleRef, context: ToolContext, now: Date, firstDay: string): boolean {
  const date = tickerStateOf(cycle)?.thesis?.next_check_date;
  if (!date) return false;
  let requested = parseWhen(String(date).replace("+00:00", "Z"))?.date;
  if (!requested) {
    log.warning(`Next check date ${String(date)} of ${cycle.ticker} is not a date: checking from now`);
    requested = now;
  }
  const clamped = clampScheduleDate(
    requested, now, context.minTradingDays, context.maxTradingDays, context.calendar, firstDay,
  );
  const note = `Next scheduled check on ${cycle.ticker}`;
  return ensureNextCheckTask(cycle.office.db, cycle.ticker, clamped, note) !== null;
}

/** Leaves the ticker with a check in the queue: the thesis date, or else the next trading day. */
export function ensureFutureScheduledTask(cycle: CycleRef): void {
  const { office, ticker } = cycle;
  const context = toolContextFor(office);
  const now = context.clock();
  const firstDay = nextSessionDay(now, context.calendar);
  if (scheduleFromThesis(cycle, context, now, firstDay)) return;
  // An alert does not count: only a check ends a buy that was not filled.
  const waiting = office.db.get(
    "SELECT id FROM scheduled_tasks WHERE UPPER(chat) = ? AND source = 'agent' AND status = 'pending' " +
      "AND when_ts > ? LIMIT 1",
    ticker, toIso(now),
  );
  if (waiting) return;
  enqueueScheduledTask(office.db, {
    agent: "portfolio_manager",
    chat: ticker,
    whenTs: `${addTradingDays(firstDay, 1, context.calendar)}T00:00:00Z`,
    source: "agent",
    reason: `Next scheduled check on ${ticker}`,
    data: { ticker },
  });
}

/** What the Risk Gate judges an order against, read now; it throws when the account or a limit is unreadable. */
export async function readRiskContext(office: Office, ticker: string | null): Promise<RiskContext> {
  const { db, flow } = office;
  const limits = activeGateLimits(db, office.settings.limits);
  const today = marketDay(flow.clock());
  const portfolio = await readGatePortfolio(db, flow.broker);
  const earnings = await earningsFields(office.marketData, ticker, today, limits);
  return { portfolio, limits, conditions: { halted: isHalted(db), today, ...earnings } };
}

/** Sends the order of an accepted decision, from the draft of the state or the one computed now. */
export async function processDraft(
  cycle: CycleRef, action: string, state: Record<string, any>, proposalId: number | null = null,
): Promise<Outcome> {
  const { office, ticker } = cycle;
  let draft = state.draft;
  if (!draft?.text) {
    // An accept that arrives before the draft was saved uses the same computation.
    try {
      draft = (await currentDraft(toolContextFor(office), ticker)).draft;
    } catch (error) {
      log.error(`Draft not computable for ${ticker}`, error);
      draft = null;
    }
  }
  if (!draft?.text || draft.side !== action) {
    return outcome({ status: "deferred", reasons: ["No valid order draft present in state"], action });
  }
  return submitAcceptedOrder(office.flow, {
    ticker, action, draft: orderDraft(draft.text), context: await readRiskContext(office, ticker), proposalId,
  });
}

/** Whether the order left, or waits to leave. */
export function orderAccepted(result: Outcome): boolean {
  return ["submitted", "filled", "queued", "pending"].includes(result.status);
}

/** The Risk Gate's verdict on the dossier; a refusal also puts the ticker back to monitoring. */
function writeVerdict(cycle: CycleRef, refusal: string | null): void {
  const { office, ticker } = cycle;
  /** Saves one section of the ticker's dossier. */
  const write = (section: string, value: unknown) =>
    writeDossierSection(office.db, { ticker, section, value, author: "risk_gate", ts: nowText(office) });
  if (refusal !== null) write("status", "monitoring");
  write("risk", {
    verdict: refusal === null ? "approved" : "declined",
    rationale: refusal ?? "Risk Gate passed",
    guardrails: [],
  });
}

/**
 * Runs the order of a proposal already claimed (status `processing`): schedules the next check and records the
 * result on the proposal and the dossier. `onRefused` is told the reasons before the dossier is written.
 */
export async function executeProposal(
  cycle: CycleRef,
  proposal: { id: number; direction: string },
  onRefused: (reasons: string) => void = () => {},
): Promise<{ accepted: boolean; orderId: number | null; reason: string }> {
  const { office, ticker } = cycle;
  let result: Outcome;
  try {
    const { draft } = await currentDraft(toolContextFor(office), ticker);
    result = await processDraft(cycle, proposal.direction, { draft }, proposal.id);
  } catch (error) {
    log.error(`Proposal order flow failed for ${ticker}`, error);
    result = outcome({ status: "deferred", reasons: [errorText(error)], action: proposal.direction });
  }
  ensureFutureScheduledTask(cycle);
  const accepted = orderAccepted(result);
  const reason = accepted ? "" : result.reasons.join("; ") || result.status;
  office.db.run(
    "UPDATE proposals SET status = ? WHERE id = ? AND status = 'processing'",
    accepted ? "accepted" : "deferred", proposal.id,
  );
  if (!accepted) onRefused(reason);
  writeVerdict(cycle, accepted ? null : reason);
  return { accepted, orderId: result.order_id, reason };
}

/** An accepted decision whose order never left must not look "accepted" next time. */
export function markNotExecuted(cycle: CycleRef, reasons: string): void {
  cycle.office.db.run(
    "UPDATE proposals SET status = 'deferred' WHERE cycle_id = ? AND status IN ('pending', 'accepted')",
    cycle.cycleId,
  );
  writeVerdict(cycle, reasons);
}
