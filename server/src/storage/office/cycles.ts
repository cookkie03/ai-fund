/** Scheduled tasks and the analysis cycles they open. */
import { systemClock, toIso } from "../../clock.ts";
import { logger } from "../../log.ts";
import type { OfficeDb } from "../office-db.ts";
import { jsonText } from "./json-text.ts";

const log = logger("storage.cycles");

export type TaskStatus = "pending" | "delivered" | "merged" | "failed" | "cancelled";

export type ScheduledTaskRow = {
  id: number;
  agent: string;
  chat: string;
  when_ts: string;
  source: string;
  reason: string;
  data_json: string;
  status: TaskStatus;
  attempts: number;
  next_attempt_ts: string | null;
  merged_into: number | null;
};

export type CycleRow = {
  id: number;
  ticker: string;
  status: string;
  opened_ts: string;
  closed_ts: string | null;
  outcome: string | null;
  budget_used_json: string;
};

/** Adds a task to the queue and returns its id. */
export function enqueueScheduledTask(db: OfficeDb, task: {
  agent: string;
  chat: string;
  whenTs: string;
  source: string;
  reason: string;
  data?: object | string;
  status?: TaskStatus;
}): number {
  return db.run(
    "INSERT INTO scheduled_tasks (agent, chat, when_ts, source, reason, data_json, status, attempts) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
    task.agent, task.chat, task.whenTs, task.source, task.reason, jsonText(task.data ?? "{}"), task.status ?? "pending",
  ).id;
}

/** A date or ISO text as an instant; text without a time zone is UTC. Null when it is not a real date. */
function instantOf(value: string | Date): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
  if (!match) return null;
  const [, day, time = "00:00", zone = "Z"] = match;
  // JavaScript reads 30 February as 2 March: a day that does not come back unchanged does not exist.
  const midnight = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight.getTime()) || !midnight.toISOString().startsWith(day!)) return null;
  const instant = new Date(`${day}T${time}${zone}`);
  return Number.isNaN(instant.getTime()) ? null : instant;
}

/**
 * Makes sure the ticker has a task for its next check date and returns its id; a task already pending on that
 * day is reused. Null when there is no date or it cannot be read.
 */
export function ensureNextCheckTask(
  db: OfficeDb,
  ticker: string,
  nextCheckDate: string | Date | null,
  note?: string | null,
): number | null {
  if (nextCheckDate === null) return null;
  const when = instantOf(nextCheckDate);
  if (!when) {
    log.warning(`Next check date unparseable: ${String(nextCheckDate)}`);
    return null;
  }
  const symbol = ticker.toUpperCase().trim();
  const whenTs = toIso(when);
  const day = whenTs.slice(0, 10);
  return db.transaction(() => {
    const existing = db.get<{ id: number }>(
      "SELECT id FROM scheduled_tasks WHERE UPPER(chat) = UPPER(?) AND source = 'agent' " +
        "AND SUBSTR(when_ts, 1, 10) = ? AND status = 'pending' LIMIT 1",
      symbol, day,
    );
    if (existing) return existing.id;
    const taskId = enqueueScheduledTask(db, {
      agent: "portfolio_manager",
      chat: symbol,
      whenTs,
      source: "agent",
      reason: (note ?? "").trim() || `Next check on ${symbol}`,
      data: { ticker: symbol, next_check_date: day },
    });
    db.eventLog?.append({
      type: "task.enqueued",
      subject: `task:${taskId}`,
      payload: { task_id: taskId, ticker: symbol, source: "agent", reason: `Next check on ${symbol}` },
      actor: "office",
    });
    return taskId;
  });
}

/** The earliest time at which a pending task is due, or `null` when the queue is empty. */
export function nextDueTs(db: OfficeDb): string | null {
  return db.get<{ due: string | null }>(
    "SELECT MIN(COALESCE(next_attempt_ts, when_ts)) AS due FROM scheduled_tasks WHERE status = 'pending'",
  )!.due;
}

/**
 * The data of the tasks of one source, in any status, whose data JSON matches `dataLike`.
 * A space after `":` is ignored on both sides: stored rows exist with and without it.
 */
export function scheduledTaskData(db: OfficeDb, source: string, dataLike: string): Record<string, any>[] {
  return db.all<{ data_json: string }>(
    `SELECT data_json FROM scheduled_tasks
     WHERE source = ? AND replace(data_json, '": ', '":') LIKE replace(?, '": ', '":')`,
    source, dataLike,
  ).map((row) => JSON.parse(row.data_json));
}

/** Pending tasks whose time, and retry time, have come. */
export function dueScheduledTasks(db: OfficeDb, nowTs?: string, limit = 50): ScheduledTaskRow[] {
  const now = nowTs ?? toIso(systemClock());
  return db.all<ScheduledTaskRow>(
    "SELECT * FROM scheduled_tasks WHERE status = 'pending' AND when_ts <= ? " +
      "AND (next_attempt_ts IS NULL OR next_attempt_ts <= ?) ORDER BY when_ts ASC, id ASC LIMIT ?",
    now, now, limit,
  );
}

/** Sets the status of a task; `delivered` and `failed` count as an attempt. */
export function markScheduledTask(db: OfficeDb, change: {
  taskId: number;
  status: TaskStatus;
  nextAttemptTs?: string | null;
  mergedInto?: number | null;
}): void {
  const { taskId, status } = change;
  if (!["pending", "delivered", "merged", "failed", "cancelled"].includes(status)) {
    throw new Error(`Invalid scheduled task status: ${status}`);
  }
  db.run(
    "UPDATE scheduled_tasks SET status = ?, " +
      "attempts = attempts + (CASE WHEN ? IN ('delivered', 'failed') THEN 1 ELSE 0 END), " +
      "next_attempt_ts = ?, merged_into = ? WHERE id = ?",
    status, status, change.nextAttemptTs, change.mergedInto, taskId,
  );
}

/** Cancels a task; false when it is not in the queue any more. */
export function cancelPendingTask(db: OfficeDb, taskId: number): boolean {
  return db.run(
    "UPDATE scheduled_tasks SET status = 'cancelled', next_attempt_ts = NULL WHERE id = ? AND status = 'pending'",
    taskId,
  ).changes === 1;
}

/** Gives a task a new time, also when it waits for a retry; false when it is not in the queue any more. */
export function movePendingTask(db: OfficeDb, taskId: number, whenTs: string): boolean {
  return db.run(
    "UPDATE scheduled_tasks SET when_ts = ?, next_attempt_ts = NULL WHERE id = ? AND status = 'pending'",
    whenTs, taskId,
  ).changes === 1;
}

/** Counts a failed delivery: the task waits for the next attempt, or ends `failed`. True when it gave up. */
export function recordFailedDelivery(db: OfficeDb, failure: {
  taskId: number;
  nextAttemptTs: string;
  maxAttempts: number;
}): boolean {
  const { taskId, nextAttemptTs, maxAttempts } = failure;
  db.run(
    "UPDATE scheduled_tasks SET attempts = attempts + 1, " +
      "status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END, " +
      "next_attempt_ts = CASE WHEN attempts + 1 >= ? THEN NULL ELSE ? END " +
      "WHERE id = ? AND status IN ('pending', 'delivered')",
    maxAttempts, maxAttempts, nextAttemptTs, taskId,
  );
  const task = getScheduledTask(db, taskId);
  if (!task) throw new Error(`Unknown scheduled task: ${taskId}`);
  return task.status === "failed";
}

/** One task, or `null`. */
export function getScheduledTask(db: OfficeDb, taskId: number): ScheduledTaskRow | null {
  return db.get<ScheduledTaskRow>("SELECT * FROM scheduled_tasks WHERE id = ?", taskId) ?? null;
}

/** Opens an analysis cycle and returns its id. */
export function openCycle(db: OfficeDb, cycle: {
  ticker: string;
  status?: string;
  openedTs?: string;
  budgetUsed?: object | string;
}): number {
  return db.run(
    "INSERT INTO cycles (ticker, status, opened_ts, budget_used_json) VALUES (?, ?, ?, ?)",
    cycle.ticker, cycle.status ?? "open", cycle.openedTs ?? toIso(systemClock()), jsonText(cycle.budgetUsed ?? "{}"),
  ).id;
}

/** Closes a cycle with its outcome; without `budgetUsed` the stored budget stays. */
export function closeCycle(db: OfficeDb, close: {
  cycleId: number;
  outcome: string;
  closedTs?: string;
  budgetUsed?: object | string;
}): void {
  db.run(
    "UPDATE cycles SET status = 'closed', outcome = ?, closed_ts = ?, " +
      "budget_used_json = COALESCE(?, budget_used_json) WHERE id = ?",
    close.outcome,
    close.closedTs ?? toIso(systemClock()),
    close.budgetUsed === undefined ? null : jsonText(close.budgetUsed),
    close.cycleId,
  );
}

/** One cycle, or `null`. */
export function getCycle(db: OfficeDb, cycleId: number): CycleRow | null {
  return db.get<CycleRow>("SELECT * FROM cycles WHERE id = ?", cycleId) ?? null;
}

/** The open cycle of a ticker, or `null`. */
export function getActiveCycle(db: OfficeDb, ticker: string): CycleRow | null {
  return db.get<CycleRow>(
    "SELECT * FROM cycles WHERE ticker = ? AND status = 'open' ORDER BY id DESC LIMIT 1", ticker,
  ) ?? null;
}

/** How many cycles are open; the scheduler uses it for free slots. */
export function countOpenCycles(db: OfficeDb): number {
  return db.get<{ n: number }>("SELECT COUNT(*) AS n FROM cycles WHERE status = 'open'")!.n;
}

/** All open cycles, oldest first. */
export function listOpenCycles(db: OfficeDb): CycleRow[] {
  return db.all<CycleRow>("SELECT * FROM cycles WHERE status = 'open' ORDER BY id ASC");
}

/** Agents whose current task belongs to a cycle. */
export function agentsWorkingOnCycle(db: OfficeDb, cycleId: number): string[] {
  return db.all<{ name: string }>(
    "SELECT name FROM agents WHERE status = 'working' AND current_task_json IS NOT NULL " +
      "AND (current_task_json LIKE ? OR current_task_json LIKE ?) ORDER BY name",
    `%"cycle_id":${Math.trunc(cycleId)}%`,
    `%"cycle_id": ${Math.trunc(cycleId)}%`,
  ).map((row) => row.name);
}

/** Every agent marked as working. */
export function workingAgentNames(db: OfficeDb): string[] {
  return db.all<{ name: string }>("SELECT name FROM agents WHERE status = 'working' ORDER BY name")
    .map((row) => row.name);
}
