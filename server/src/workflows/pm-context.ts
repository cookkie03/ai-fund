/** The opening of a ticker cycle: compaction of the previous chat and the prompt with past outcomes and lessons. */
import { tradeFacts } from "../analysis/trade-results.ts";
import { translateTask, type ScheduledTask } from "../scheduling/tasks.ts";
import { compactChat } from "../storage/office/agents.ts";
import { closedTrades, latestTradeReviews, lucaOpinion } from "../storage/office/reviews.ts";
import { getTickerState, parseStateJson } from "../storage/office/tickers.ts";
import { nowText, type Office } from "./context.ts";

const MAX_LESSONS = 3;

/** Adds to a chat the note that the previous cycle of the ticker ended and a new one started. */
export function compactForCycle(office: Office, chatId: number, ticker: string, cycleId: number): void {
  const now = nowText(office);
  const previous = office.db.get<{ id: number; closed_ts: string | null; outcome: string | null }>(
    "SELECT id, closed_ts, outcome FROM cycles WHERE ticker = ? AND id != ? ORDER BY id DESC LIMIT 1",
    ticker, cycleId,
  );
  const summaryText = previous
    ? `[Compaction] Cycle #${previous.id} ended: ${previous.closed_ts || "unknown"} ` +
      `(outcome: ${previous.outcome ?? "None"}). Current cycle #${cycleId} started: ${now}.`
    : `[Compaction] First cycle #${cycleId} started: ${now}.`;
  compactChat(office.db, { chatId, summaryText, author: "system", cycleId, ts: now });
}

/** The value as text for a prompt, "None" for null. */
function shown(value: unknown): string {
  if (value === undefined) return "";
  return value === null ? "None" : String(value);
}

/** The prompt line about the ticker's sector, or null. */
function sectorViewLine(office: Office, ticker: string, state: Record<string, any>): string | null {
  const security = office.db.get<{ sector: string | null }>(
    "SELECT sector FROM securities WHERE UPPER(symbol) = UPPER(?)", ticker,
  );
  const sector = security?.sector || null;
  let view = state.sector_view;
  if (!view && sector) {
    view = office.db.get<{ perf_json: string }>(
      "SELECT perf_json FROM sector_performance WHERE sector = ? ORDER BY ts DESC LIMIT 1", sector,
    )?.perf_json;
  }
  if (!view) return null;
  return `Sector view (${sector || "macro"}): ${typeof view === "string" ? view : JSON.stringify(view)}`;
}

/** The prompt line saying how the last decision on the ticker ended. */
function previousDecisionLine(office: Office, ticker: string, state: Record<string, any>): string {
  const proposal = office.db.get<{ status: string; decision_reason: string | null; direction: string }>(
    "SELECT status, decision_reason, direction FROM proposals WHERE ticker = ? AND decided_ts IS NOT NULL " +
      "ORDER BY id DESC LIMIT 1",
    ticker,
  );
  const decision = proposal
    ? { action: proposal.direction, status: proposal.status, reason: proposal.decision_reason || "no reason recorded" }
    : state.decision;
  if (!decision || typeof decision !== "object" || Object.keys(decision).length === 0) {
    return "Outcome of previous decision: no previous decision recorded.";
  }
  return `Outcome of previous decision: ${shown(decision.action)} (${shown(decision.status)}) - ${shown(decision.reason)}`;
}

/** The last 3 lessons from closed trades on the ticker, with Luca's opinion next to them, never mixed. */
function pastLessons(office: Office, ticker: string): string[] {
  const lines: string[] = [];
  for (const trade of closedTrades(office.db, { ticker })) {
    const reviews = latestTradeReviews(office.db, trade.id);
    const byAgent = reviews.find((review) => review.author.startsWith("ticker:"));
    const opinion = lucaOpinion(reviews);
    if (!byAgent?.lesson && !opinion) continue;
    if (lines.length === MAX_LESSONS) break;
    const facts = tradeFacts(trade);
    const multiple = facts.multiple_of_initial_risk;
    const risk = typeof multiple === "number"
      ? `${multiple >= 0 ? "+" : ""}${multiple.toFixed(2)} times the initial risk`
      : "risk multiple unknown";
    let line = `- ${trade.closed_ts!.slice(0, 10)}, exit ${shown(facts.exit_reason)}, ${risk}, `;
    line += byAgent?.lesson
      ? `decision ${byAgent.decision_quality}: ${byAgent.lesson}`
      : "no lesson from the ticker agent";
    if (opinion) line += `\n  ${opinion}`;
    lines.push(line);
  }
  if (lines.length === 0) return [];
  return [`Lessons from the last closed trades on ${ticker} (suggestions: one trade is not a rule):`, ...lines];
}

/** The opening prompt of a cycle: the task, then sector view, previous outcomes and past lessons. */
export function openingPrompt(office: Office, task: ScheduledTask, ticker: string): string {
  const state = parseStateJson(getTickerState(office.db, ticker)) || {};
  const extras: string[] = [];
  const sectorView = sectorViewLine(office, ticker, state);
  if (sectorView) extras.push(sectorView);
  extras.push(previousDecisionLine(office, ticker, state));
  const last = office.db.get<{ outcome: string | null; closed_ts: string | null }>(
    "SELECT outcome, closed_ts FROM cycles WHERE ticker = ? AND status = 'closed' ORDER BY id DESC LIMIT 1", ticker,
  );
  // What happened matters more than what was decided: an accepted order that never left ends Auto-deferred.
  if (last?.outcome) extras.push(`Outcome of previous cycle: ${last.outcome} (${shown(last.closed_ts)}).`);
  extras.push(
    "This is a new cycle: the previous analysis is context, not work already done. " +
      "Update the thesis with today's data.",
  );
  extras.push(...pastLessons(office, ticker));
  return `${translateTask(task)}\n\n${extras.join("\n")}`;
}
