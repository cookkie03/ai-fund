/** Scheduled-task rows: decoding a `scheduled_tasks` row and recording a delivery that failed. */
import { toIso } from "../clock.ts";
import { errorText, logger } from "../log.ts";
import {
  MAX_DELIVERY_ATTEMPTS, TASK_SOURCES, recordTaskFailure, type ScheduledTask, type TaskSource,
} from "../scheduling/tasks.ts";
import { recordFailedDelivery, type ScheduledTaskRow } from "../storage/office/cycles.ts";
import { addInbox } from "../storage/office/versions.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { parseWhen } from "../tools/context.ts";

const log = logger("workflows.task-rows");

/** The date of a scheduled task; throws when unreadable. */
function instant(text: string): Date {
  const parsed = parseWhen(text);
  if (!parsed) throw new Error(`Unreadable time of a scheduled task: ${text}`);
  return parsed.date;
}

/** The data of a scheduled task; empty when missing or unreadable. */
function dataOf(json: string): Record<string, unknown> {
  if (!json) return {};
  try {
    return JSON.parse(json) || {};
  } catch (error) {
    log.warning("Scheduled task data unreadable", error);
    return {};
  }
}

/** A stored row as a task. */
export function rowToScheduledTask(row: ScheduledTaskRow): ScheduledTask {
  const known = (TASK_SOURCES as readonly string[]).includes(row.source);
  return {
    agent: row.agent,
    chat: row.chat,
    when: instant(row.when_ts),
    source: known ? (row.source as TaskSource) : "agent",
    reason: row.reason,
    data: dataOf(row.data_json),
    mergedFrom: [],
    taskId: String(row.id),
    attempts: row.attempts,
    nextAttemptNotBefore: row.next_attempt_ts ? instant(row.next_attempt_ts) : null,
  };
}

/** Tries the task again later; after the last attempt it stops and tells Luca in the inbox. */
export function recordDeliveryFailure(db: OfficeDb, task: ScheduledTask, error: unknown, now: Date): void {
  const retryAt = toIso(recordTaskFailure(task, now).nextAttemptNotBefore!);
  // A trade review never gives up: its attempts also count the reviews that failed (trade-review.ts).
  const maxAttempts = task.source === "trade_review" ? Number.MAX_SAFE_INTEGER : MAX_DELIVERY_ATTEMPTS;
  // A merged delivery failed as a whole: every task in it counts the attempt and waits.
  const ids = task.mergedFrom.length > 0 ? task.mergedFrom : [task.taskId];
  db.transaction(() => {
    const gaveUp = ids
      .filter((id) => recordFailedDelivery(db, { taskId: Number(id), nextAttemptTs: retryAt, maxAttempts }))
      .map((id) => `#${id}`);
    if (gaveUp.length === 0) return;
    addInbox(db, {
      kind: "error",
      text:
        `Task ${gaveUp.join(", ")} on ${task.chat} was not delivered after ${MAX_DELIVERY_ATTEMPTS} ` +
        `attempts and will not be tried again: ${task.reason} (${errorText(error)})`,
      ts: toIso(now),
    });
  });
}
