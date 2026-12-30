/** What a recurring job of the scheduler is, and the memory of its last run in the event log. */
import { parseIso, toIso } from "../../clock.ts";
import type { DataCache } from "../../data/cache.ts";
import { logger } from "../../log.ts";
import type { OfficeDb } from "../../storage/office-db.ts";
import type { Office } from "../../workflows/context.ts";
import type { RuntimeEventLog } from "../events.ts";

const log = logger("runtime.jobs");

/** What the jobs work with. The settings are always the current ones: `office.settings`. */
export type JobContext = { db: OfficeDb; office: Office; cache: DataCache; events: RuntimeEventLog };

export type Job = {
  name: string;
  /** False for a job so frequent that its runs would only fill the event log. */
  storesRuns: boolean;
  /** When it should run next, in the past or `now` when it is due; null when it has nothing to do. */
  nextRun(now: Date): Date | null;
  /** An error goes up to the scheduler, which records it. */
  run(now: Date): Promise<void> | void;
};

/** The last recorded run of a job, also from before a restart. */
export function lastRun(db: OfficeDb, name: string): Date | null {
  const row = db.get<{ ts: string; payload: string }>(
    "SELECT payload, ts FROM events WHERE type = 'job.ran' AND subject = ? ORDER BY id DESC LIMIT 1", `job:${name}`,
  );
  if (!row) return null;
  try {
    return parseIso(JSON.parse(row.payload || "{}").ts || row.ts);
  } catch (error) {
    log.warning(`Last run of ${name} unreadable: it runs again`, error);
    return null;
  }
}

/** Records that a job runs now. Written first: a job that fails waits its interval like any other. */
export function recordRun(events: RuntimeEventLog, name: string, now: Date): void {
  events.append({
    type: "job.ran", subject: `job:${name}`, payload: { job: name, ts: toIso(now) }, actor: "scheduler",
  });
}
