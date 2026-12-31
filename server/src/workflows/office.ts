/** The Office engine: delivery of scheduled tasks, cycles running side by side, one scheduler pass and stop. */
import { logger } from "../log.ts";
import { cancelBuysAtCheck } from "../execution/order-flow.ts";
import { isHalted } from "../execution/system-halt.ts";
import { makeExternalAlertTask, mergeTasks, translateTask, type ScheduledTask } from "../scheduling/tasks.ts";
import { getAgent } from "../config/office-settings.ts";
import { appendMessage, getOrCreateChat, registerAgent } from "../storage/office/agents.ts";
import {
  countOpenCycles, dueScheduledTasks, enqueueScheduledTask, getActiveCycle, getScheduledTask, markScheduledTask,
  openCycle,
} from "../storage/office/cycles.ts";
import { writeDossierSection } from "../storage/office/tickers.ts";
import { toIso } from "../clock.ts";
import { nowText, startWork, type Office } from "./context.ts";
import { runCycle } from "./cycle.ts";
import { activateMarketAnalyst, isMarketAnalyst } from "./market-analyst.ts";
import { checkDbSize, closeInterruptedCycle } from "./maintenance.ts";
import { compactForCycle, openingPrompt } from "./pm-context.ts";
import { recordDeliveryFailure, rowToScheduledTask } from "./task-rows.ts";
import { runTradeReview } from "./trade-review.ts";

const log = logger("workflows.office");

/** Turns an external alert (price, calendar, earnings) into a task due now and returns its id. */
export function ingestExternalAlert(
  office: Office, alertType: string, ticker: string, reason: string, data?: Record<string, unknown>,
): number {
  const task = makeExternalAlertTask(alertType, ticker, reason, office.flow.clock(), data);
  return enqueueScheduledTask(office.db, {
    agent: task.agent, chat: task.chat, whenTs: nowText(office), source: task.source, reason: task.reason,
    data: task.data,
  });
}

/** Marks a scheduled task as delivered. */
function markDelivered(office: Office, task: ScheduledTask): void {
  if (task.taskId) markScheduledTask(office.db, { taskId: Number(task.taskId), status: "delivered" });
}

/** A task for a ticker whose cycle is open becomes a message to its two coordinators. */
function appendToCycle(office: Office, task: ScheduledTask, ticker: string, cycleId: number): void {
  const { db } = office;
  const text = `[New task during open cycle]\n${translateTask(task)}`;
  const ts = nowText(office);
  // All or nothing: a delivery that fails halfway is retried and must not repeat a message.
  db.transaction(() => {
    for (const recipient of ["portfolio_manager", `ticker:${ticker}`]) {
      const chatId = getOrCreateChat(db, recipient, ticker);
      appendMessage(db, { chatId, author: "system", text, cycleId, ts });
    }
    markDelivered(office, task);
  });
}

/** Prepares the chats and the dossier of a new cycle, then runs it. */
async function openAndRunCycle(
  office: Office, task: ScheduledTask, ticker: string, cycleId: number, now: string,
): Promise<string> {
  const { db } = office;
  try {
    try {
      await cancelBuysAtCheck(office.flow, now);
    } catch (error) {
      log.error(`Unfilled buys not checked before the cycle on ${ticker}`, error); // the next broker sync tries again
    }
    const pm = getOrCreateChat(db, "portfolio_manager", ticker);
    compactForCycle(office, pm, ticker, cycleId);
    const text = openingPrompt(office, task, ticker);
    appendMessage(db, { chatId: pm, author: "system", text, cycleId, ts: now });

    const desk = `ticker:${ticker}`;
    registerAgent(db, { name: desk, role: "ticker_agent", config: getAgent(office.settings, desk) });
    const chatId = getOrCreateChat(db, desk, ticker);
    compactForCycle(office, chatId, ticker, cycleId);
    appendMessage(db, { chatId, author: "system", text, cycleId, ts: now });
    writeDossierSection(db, { ticker, section: "status", value: "analyzing", author: desk, ts: now });
    return await runCycle(office, ticker, cycleId);
  } catch (error) {
    closeInterruptedCycle(office, cycleId, ticker);
    throw error;
  } finally {
    office.liveCycles.delete(cycleId);
  }
}

/**
 * Delivers a task: opens a cycle, adds it to the ticker's open one, or runs the Market Analyst or a trade
 * review. With `wait` false it returns as soon as the work has started; the task is then already delivered.
 * A delivery that fails throws, so the caller can try it again later. Null when the system is halted.
 */
export async function deliver(
  office: Office, task: ScheduledTask, { wait = true }: { wait?: boolean } = {},
): Promise<number | string | null> {
  const { db } = office;
  if (isHalted(db)) {
    log.info("Office halted: delivery suppressed");
    return null;
  }
  const now = nowText(office);
  db.eventLog?.append({
    type: "task.delivered",
    subject: `task:${task.taskId}`,
    payload: { task_id: task.taskId, chat: task.chat, agent: task.agent },
    actor: "office",
  });

  if (task.source === "trade_review") {
    // Marked first: a review that fails puts its own task back in the queue.
    markDelivered(office, task);
    const review = startWork(office, `Trade review ${task.taskId}`, () => runTradeReview(office, task));
    if (wait) await review;
    return "trade_review_started";
  }

  if (isMarketAnalyst(task.agent)) {
    if (wait) await activateMarketAnalyst(office, task);
    else startWork(office, `Market analyst activation ${task.taskId}`, () => activateMarketAnalyst(office, task));
    markDelivered(office, task);
    return "market_analyst_activated";
  }

  const ticker = task.chat.toUpperCase().trim();
  const active = getActiveCycle(db, ticker);
  if (active) {
    appendToCycle(office, task, ticker, active.id);
    return active.id;
  }
  const cycleId = openCycle(db, { ticker, openedTs: now, budgetUsed: { messages: 0, subagents: 0, total: 0 } });
  office.liveCycles.add(cycleId);
  try {
    db.eventLog?.append({
      type: "cycle.opened",
      subject: `cycle:${cycleId}`,
      payload: { cycle_id: cycleId, ticker },
      actor: "office",
    });
  } catch (error) {
    // A cycle opened but never started must not stay open.
    closeInterruptedCycle(office, cycleId, ticker);
    office.liveCycles.delete(cycleId);
    throw error;
  }
  const cycle = startWork(office, `Cycle ${cycleId}`, () => openAndRunCycle(office, task, ticker, cycleId, now));
  markDelivered(office, task);
  return wait ? cycle : cycleId;
}

/** Marks the queued tasks fused into the delivered one. */
function markMerged(office: Office, task: ScheduledTask): void {
  const into = task.taskId ? Number(task.taskId) : null;
  for (const id of task.mergedFrom.map(Number)) {
    if (id === into) continue;
    markScheduledTask(office.db, { taskId: id, status: "merged", mergedInto: into });
    office.db.eventLog?.append({
      type: "task.merged",
      subject: `task:${id}`,
      payload: { task_id: id, merged_into: into },
      actor: "office",
    });
  }
}

/**
 * One scheduler pass: starts the due tasks, up to `max_parallel` cycles at once, without waiting for them.
 * A task for a ticker with an open cycle is added to it and takes no slot. Returns what each delivery gave.
 */
export async function runOnce(office: Office, now: Date = office.flow.clock()): Promise<string[]> {
  const { db } = office;
  if (isHalted(db)) return [];
  checkDbSize(office);

  // Merged originals are marked only once the composite is delivered, so one skipped for lack of a slot
  // is merged again on the next pass.
  const due = dueScheduledTasks(db, toIso(now)).map(rowToScheduledTask);
  const tasks = mergeTasks(due).sort(
    (a, b) => a.when.getTime() - b.when.getTime() || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0),
  );
  // Free slots come from the database: max_parallel minus the cycles open now.
  let free = office.settings.max_parallel - countOpenCycles(db);
  const results: string[] = [];

  for (const task of tasks) {
    if (office.stopping.signal.aborted) break; // a task delivered now would never start
    const active = isMarketAnalyst(task.agent) ? null : getActiveCycle(db, task.chat.toUpperCase().trim());
    if (!active && free <= 0) continue;
    const ids = task.mergedFrom.length > 0 ? task.mergedFrom : [task.taskId];
    // Cancelled from the cockpit during this pass: the next pass reads the queue again.
    if (ids.some((id) => getScheduledTask(db, Number(id))?.status !== "pending")) continue;

    let result: number | string | null;
    try {
      result = await deliver(office, task, { wait: false });
    } catch (error) {
      log.error(`Failed delivering task ${task.taskId}`, error);
      recordDeliveryFailure(db, task, error, now);
      continue;
    }
    if (result === null) break; // the halt arrived during this pass: this task and the rest stay queued
    if (!active) free -= 1;
    results.push(String(result));
    markMerged(office, task);
  }
  return results;
}

/** Stops the agents at work; their cycles stay open and resume at the next start. */
export function stop(office: Office): void {
  office.stopping.abort();
  office.harness.close();
}
