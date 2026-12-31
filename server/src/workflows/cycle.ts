/** The loop of a ticker analysis cycle, from the opening prompt to the decision of the Portfolio Manager. */
import { RunCancelled } from "../agents/types.ts";
import { logger } from "../log.ts";
import { getOrCreateChat, setAgentStatus } from "../storage/office/agents.ts";
import { agentsWorkingOnCycle, closeCycle, getCycle } from "../storage/office/cycles.ts";
import { getTickerState, parseStateJson, setTickerState, writeDossierSection } from "../storage/office/tickers.ts";
import { addInbox } from "../storage/office/versions.ts";
import { countCycleMessage } from "../tools/context.ts";
import { deferredBuyEntry } from "../tools/drafting.ts";
import { nowText, toolContextFor, type Office } from "./context.ts";
import {
  ensureFutureScheduledTask, executeProposal, markNotExecuted, orderAccepted, processDraft, tickerStateOf,
} from "./cycle-decisions.ts";
import { agentTurn, ANALYST_AGENTS, coordinatorOf, say, type Cycle } from "./cycle-turns.ts";

const log = logger("workflows.cycle");

const MAX_COORDINATOR_NUDGES = 2;

/** The highest message id of a chat matching a further SQL condition; 0 when none does. */
function maxId(cycle: Cycle, chatId: number, condition = "", ...params: (string | number)[]): number {
  return cycle.office.db.get<{ m: number }>(
    `SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ? ${condition}`, chatId, ...params,
  )!.m;
}

/**
 * A new cycle with its read marks: the opening is unread for the ticker agent only, and every other agent is
 * woken only by what is written from now on.
 */
function startCycle(office: Office, ticker: string, cycleId: number): Cycle {
  const cycle: Cycle = { office, ticker, cycleId, lastSeen: new Map(), nudges: 0 };
  const pm = getOrCreateChat(office.db, "portfolio_manager", ticker);
  const desk = getOrCreateChat(office.db, coordinatorOf(cycle), ticker);
  cycle.lastSeen.set(pm, maxId(cycle, pm));
  cycle.lastSeen.set(desk, maxId(cycle, desk, "AND (cycle_id IS NULL OR cycle_id != ?)", cycleId));
  for (const analyst of ANALYST_AGENTS) {
    const chatId = getOrCreateChat(office.db, analyst, ticker);
    cycle.lastSeen.set(chatId, maxId(cycle, chatId));
  }
  return cycle;
}

/** Closes the cycle; the proposals still pending follow its outcome. */
function close(cycle: Cycle, result: string): string {
  const { office, ticker, cycleId } = cycle;
  const { db } = office;
  const now = nowText(office);
  closeCycle(db, { cycleId, outcome: result, closedTs: now });
  db.run(
    "UPDATE proposals SET status = ?, decided_ts = COALESCE(decided_ts, ?), " +
      "decided_by = COALESCE(decided_by, 'portfolio_manager') WHERE cycle_id = ? AND status = 'pending'",
    result === "accepted" ? "accepted" : "deferred", now, cycleId,
  );
  if (result === "auto_deferred") {
    writeDossierSection(db, { ticker, section: "status", value: "monitoring", author: "system", ts: now });
  }
  db.eventLog?.append({
    type: "cycle.closed",
    subject: `cycle:${cycleId}`,
    payload: { cycle_id: cycleId, ticker, outcome: result },
    actor: "cycle",
  });
  return result;
}

/** Makes sure a future task is scheduled, then closes the cycle. */
function closeAndSchedule(cycle: Cycle, result: string): string {
  ensureFutureScheduledTask(cycle);
  return close(cycle, result);
}

/** A decision belongs to its cycle: a new cycle must not inherit the previous one. */
function clearPreviousDecision(cycle: Cycle): void {
  const state = tickerStateOf(cycle);
  if (!state || state.decision === undefined || state.decision === null) return;
  delete state.decision;
  setTickerState(cycle.office.db, { ticker: cycle.ticker, state, updatedTs: nowText(cycle.office) });
}

/** Closes the cycle when its message budget is spent. */
function budgetExhausted(cycle: Cycle): string | null {
  const { office, ticker, cycleId } = cycle;
  let used: Record<string, number> = {};
  try {
    used = JSON.parse(getCycle(office.db, cycleId)?.budget_used_json || "{}");
  } catch (error) {
    log.warning("Cycle budget usage unreadable", error);
  }
  const total = used.total ?? 0;
  const limit = office.settings.budgets.cycle_budget;
  if (total < limit) return null;
  addInbox(office.db, {
    kind: "warning", text: `Cycle budget exhausted for ${ticker} (used: ${total})`, ts: nowText(office),
  });
  say(cycle, "portfolio_manager", "system", `Deterministic auto-deferral: cycle budget (${limit}) exhausted.`);
  return closeAndSchedule(cycle, "auto_deferred");
}

/** Acts on a proposal of this cycle already decided by the Portfolio Manager. */
async function decidedProposal(cycle: Cycle): Promise<string | null> {
  const { office, ticker, cycleId } = cycle;
  const proposal = office.db.get<{ id: number; status: string; direction: string }>(
    "SELECT * FROM proposals WHERE ticker = ? AND cycle_id = ? AND status IN ('accepted', 'deferred', 'rejected') " +
      "ORDER BY id DESC LIMIT 1",
    ticker, cycleId,
  );
  if (!proposal) return null;
  if (proposal.status === "deferred") return closeAndSchedule(cycle, "deferred");
  if (proposal.status === "rejected") return closeAndSchedule(cycle, "auto_deferred");
  const claimed = office.db.run(
    "UPDATE proposals SET status = 'processing' WHERE id = ? AND status = 'accepted'", proposal.id,
  ).changes === 1;
  if (!claimed) return closeAndSchedule(cycle, "auto_deferred");
  const { accepted } = await executeProposal(cycle, proposal, (reasons) => {
    addInbox(office.db, { kind: "warning", text: `Risk Gate ${ticker}: ${reasons}`, ts: nowText(office) });
    say(cycle, "portfolio_manager", "system", `Auto-deferred: order not executed. Reason: ${reasons}`);
  });
  return close(cycle, accepted ? "accepted" : "auto_deferred");
}

/**
 * Saves the reason of an accept_order or defer, which name no proposal, on the one pending in this cycle.
 * Returns its id when the decision follows its direction.
 */
async function recordDirectDecision(cycle: Cycle, decision: Record<string, any>): Promise<number | null> {
  const { office, cycleId } = cycle;
  const proposal = office.db.get<{ id: number; direction: string }>(
    "SELECT id, direction FROM proposals WHERE cycle_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", cycleId,
  );
  if (!proposal) return null;
  office.db.run("UPDATE proposals SET decision_reason = ? WHERE id = ?", decision.reason ?? null, proposal.id);
  if (decision.action === "defer") {
    const { entry } = await deferredBuyEntry(toolContextFor(office), proposal.id);
    office.db.run("UPDATE proposals SET proposed_entry = ? WHERE id = ?", entry, proposal.id);
  }
  return proposal.direction === decision.action ? proposal.id : null;
}

/** Acts on a decision the Portfolio Manager wrote in the ticker state. */
async function directDecision(cycle: Cycle): Promise<string | null> {
  let state: Record<string, any> = {};
  try {
    state = parseStateJson(getTickerState(cycle.office.db, cycle.ticker)) || {};
  } catch (error) {
    log.warning("Ticker state unreadable", error);
  }
  const decision = state.decision;
  if (!decision || !["accepted", "deferred"].includes(decision.status)) return null;
  const proposalId = await recordDirectDecision(cycle, decision);
  if (decision.action === "defer") return closeAndSchedule(cycle, "deferred");
  if (decision.action !== "buy" && decision.action !== "sell") return null;

  const result = await processDraft(cycle, decision.action, state, proposalId);
  ensureFutureScheduledTask(cycle);
  if (orderAccepted(result)) return close(cycle, "accepted");
  const reasons = result.reasons.join("; ") || result.status;
  say(cycle, "portfolio_manager", "system",
    `Auto-deferred: order not executed (${result.status}). Reason: ${reasons}`);
  markNotExecuted(cycle, reasons);
  return close(cycle, "auto_deferred");
}

/** The agents with unread messages of others, analysts first, then the ticker agent, then the PM. */
function agentsToStep(cycle: Cycle): [agent: string, chatId: number][] {
  return [...ANALYST_AGENTS, coordinatorOf(cycle), "portfolio_manager"].flatMap((agent) => {
    const chatId = getOrCreateChat(cycle.office.db, agent, cycle.ticker);
    const seen = cycle.lastSeen.get(chatId) ?? 0;
    const others = agent === "portfolio_manager"
      ? maxId(cycle, chatId, "AND id > ? AND author NOT IN ('portfolio_manager', 'pm')", seen)
      : maxId(cycle, chatId, "AND id > ? AND author != ?", seen, agent);
    return others > seen ? [[agent, chatId] as [string, number]] : [];
  });
}

/**
 * Wakes a ticker agent that stopped without a proposal: models sometimes end a turn with a question, as if a
 * human were there. It is reminded twice that it must act.
 */
function nudgeCoordinator(cycle: Cycle): boolean {
  if (cycle.nudges >= MAX_COORDINATOR_NUDGES) return false;
  cycle.nudges += 1;
  say(cycle, coordinatorOf(cycle), "system",
    `No one will answer questions: proceed now, in this cycle #${cycle.cycleId} you have not yet submitted any ` +
    "proposal (thesis and proposals from previous cycles do not count): question the specialists with " +
    "send_message or, if you already have the contributions, record the thesis with write_thesis and send the " +
    "proposal with submit_proposal.");
  return true;
}

/** An analyst's closing reply must reach who asked, even if the model did not address it. */
function relayToCaller(cycle: Cycle, analyst: string, chatId: number, text: string, sentTo: Set<string>): void {
  const { office, cycleId } = cycle;
  const caller = office.db.get<{ author: string }>(
    "SELECT author FROM messages WHERE chat_id = ? AND cycle_id = ? AND author != ? ORDER BY id DESC LIMIT 1",
    chatId, cycleId, analyst,
  )?.author;
  let destination = coordinatorOf(cycle);
  if (caller === "portfolio_manager" || caller === "pm") destination = "portfolio_manager";
  else if (caller?.startsWith("ticker:")) destination = caller;
  if (sentTo.has(destination)) return;
  say(cycle, destination, analyst, text);
  countCycleMessage(office.db, cycleId);
}

/** One round: the agents with something to read take their turns, one after the other. */
async function stepAgents(cycle: Cycle, agents: [string, number][]): Promise<string | null> {
  for (const [agent, chatId] of agents) {
    cycle.lastSeen.set(chatId, maxId(cycle, chatId));
    const { result, sentTo } = await agentTurn(cycle, agent, chatId);
    if (!result) {
      if (agent === "portfolio_manager" || agent.startsWith("ticker:")) return closeAndSchedule(cycle, "auto_deferred");
      continue;
    }
    if (result.content && result.finished) say(cycle, chatId, agent, result.content);
    if (ANALYST_AGENTS.includes(agent) && result.content) {
      relayToCaller(cycle, agent, chatId, result.content, sentTo);
    }
  }
  return null;
}

/** Steps the agents again and again until the cycle has a result. */
async function loop(cycle: Cycle): Promise<string> {
  clearPreviousDecision(cycle);
  while (true) {
    const ended = budgetExhausted(cycle) ?? (await decidedProposal(cycle)) ?? (await directDecision(cycle));
    if (ended) return ended;
    const agents = agentsToStep(cycle);
    if (agents.length === 0) {
      if (nudgeCoordinator(cycle)) continue;
      return closeAndSchedule(cycle, "auto_deferred"); // nobody has anything to read
    }
    const failed = await stepAgents(cycle, agents);
    if (failed) return failed;
  }
}

/** A cycle left open by a failure is closed, and the agents working on it go back to idle. */
function finalize(cycle: Cycle, suspended: boolean): void {
  const { office, ticker, cycleId } = cycle;
  try {
    if (getCycle(office.db, cycleId)?.status === "open" && !suspended) close(cycle, "interrupted");
    const stale = new Set([...agentsWorkingOnCycle(office.db, cycleId), "portfolio_manager", `ticker:${ticker}`]);
    for (const agent of [...stale].sort()) {
      try {
        setAgentStatus(office.db, { agent, status: "idle", ts: nowText(office) });
      } catch (error) {
        log.error(`Failed to idle agent ${agent} after cycle ${cycleId}`, error);
      }
    }
  } catch (error) {
    log.error(`Failed to finalize cycle ${cycleId}`, error);
  }
}

/** Runs the cycle until the PM decides or the budget is spent; returns the outcome. */
export async function runCycle(office: Office, ticker: string, cycleId: number): Promise<string> {
  const cycle = startCycle(office, ticker.toUpperCase().trim(), cycleId);
  let suspended = false;
  try {
    return await loop(cycle);
  } catch (error) {
    if (!(error instanceof RunCancelled)) throw error;
    // AI Fund is stopping. The cycle stays open: the next start finds it and schedules the analysis again.
    log.info(`Cycle ${cycleId} on ${cycle.ticker} suspended: AI Fund is stopping`);
    suspended = true;
    return "interrupted";
  } finally {
    finalize(cycle, suspended);
  }
}
