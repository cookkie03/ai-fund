/** Runtime and broker health, and the backup list. */
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { errorText, logger } from "../../log.ts";
import packageFile from "../../../package.json" with { type: "json" };
import { listBackupRecords } from "../../storage/office/versions.ts";
import { isHalted } from "../../execution/system-halt.ts";
import type { ReadContext } from "../types.ts";
import { floatText } from "./float-text.ts";
import { runningSettings } from "./settings.ts";

const log = logger("runtime.reads.health");
const RUNTIME_VERSION = packageFile.version;

/** The one-line state the cockpit polls. */
export function health(context: ReadContext & { accountLabel: string }) {
  const { db } = context;
  const status = context.status();
  return {
    account_label: context.accountLabel,
    runtime_version: RUNTIME_VERSION,
    halted: isHalted(db),
    broker_stream_connected: status.streamConnected,
    broker_configured: status.brokerConfigured,
    next_scheduler_due_ts: db.get<{ due: string | null }>(
      "SELECT MIN(COALESCE(next_attempt_ts, when_ts)) AS due FROM scheduled_tasks WHERE status = 'pending'",
    )?.due ?? null,
    db_size_bytes: db.sizeBytes(),
    last_event_id: db.get<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM events")!.id,
  };
}

/** The commit this code runs from, null outside a git checkout (the Docker image). */
function gitCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (error) {
    log.debug(`Git commit unknown: ${errorText(error)}`);
    return null;
  }
}

/** The size of a file in bytes, 0 when it does not exist. */
function fileSize(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

/** Last run, outcome and next run of each job, from the events the scheduler writes. */
function jobStates(context: ReadContext) {
  const { db } = context;
  /** For each subject, one column of its latest event of this type. */
  const latest = (type: string, column: string) => new Map(db.all<{ subject: string; value: string | null }>(
    `SELECT subject, ${column} AS value FROM events ` +
      "WHERE id IN (SELECT MAX(id) FROM events WHERE type = ? GROUP BY subject)",
    type,
  ).map((row) => [row.subject, row.value]));
  const runs = latest("job.ran", "COALESCE(json_extract(payload, '$.ts'), ts)");
  const ends = latest("job.finished", "json_extract(payload, '$.error')");
  const halted = isHalted(db);
  return Object.entries(context.status().nextRuns).map(([name, nextRun]) => {
    const subject = `job:${name}`;
    const error = ends.get(subject) ?? null;
    return {
      name,
      last_run_ts: runs.get(subject) ?? null,
      last_status: ends.has(subject) ? ((error ? "error" : "ok") as "ok" | "error") : null,
      last_error: error,
      // During a halt no job runs, so the time computed before it is not true any more.
      next_run_ts: halted ? null : nextRun,
    };
  });
}

/** Asks the broker for the account now; any failure is the answer the page shows. */
async function brokerState(context: ReadContext) {
  if (!context.broker) return { ok: false, detail: "No broker keys for this account" };
  try {
    const account = await context.broker.getAccount();
    return { ok: true, detail: `Equity: ${floatText(account.equity)}` };
  } catch (error) {
    log.warning("Broker check failed", error);
    return { ok: false, detail: errorText(error) };
  }
}

/** Outcome of the last agent run: the model is not called just to fill this page. */
function modelState(context: ReadContext) {
  // A cancelled run says nothing about the model.
  const run = context.db.get<{ ts: string; status: string; error: string | null }>(
    "SELECT ts, json_extract(payload, '$.status') AS status, json_extract(payload, '$.error') AS error " +
      "FROM events WHERE type = 'agent.run_finished' AND json_extract(payload, '$.status') != 'RunCancelled' " +
      "ORDER BY id DESC LIMIT 1",
  );
  if (!run) return { ok: null, detail: "No agent has run yet" };
  if (run.status === "ok") return { ok: true, detail: `Last agent run succeeded, ${run.ts}` };
  return { ok: false, detail: `Last agent run failed: ${run.error || run.status}` };
}

/** What the Health page shows. A value nobody has stored or checked is null, never a guess. */
export async function runtimeHealth(context: ReadContext) {
  const { db } = context;
  const started: string | null =
    db.get<{ ts: string }>("SELECT ts FROM events WHERE type = 'runtime.started' ORDER BY id DESC LIMIT 1")?.ts ?? null;
  const errors = db.all<{ ts: string; kind: string; text: string }>(
    "SELECT ts, kind, text FROM inbox WHERE kind LIKE '%error%' OR text LIKE '%error%' ORDER BY id DESC LIMIT 5",
  ).map((row) => ({ ts: row.ts, source: row.kind, message: row.text }));
  return {
    version: RUNTIME_VERSION,
    commit: gitCommit(),
    started_ts: started,
    uptime_s: started ? Math.max(0, Math.trunc((context.clock().getTime() - Date.parse(started)) / 1000)) : null,
    db: {
      path_label: db.path,
      size_bytes: db.sizeBytes(),
      wal_bytes: fileSize(`${db.path}-wal`),
      alert_mb: runningSettings(context).db_size_alert_mb,
      last_backup_ts: listBackupRecords(db, 1)[0]?.ts ?? null,
    },
    jobs: jobStates(context),
    errors,
    sse_clients: null, // the number of open event streams is not part of what a read may see
    broker: await brokerState(context),
    llm: modelState(context),
  };
}

/** The newest backup files. */
export function backups(context: ReadContext) {
  return listBackupRecords(context.db, 100).map(({ name, ts, size_bytes }) => ({ name, ts, size_bytes }));
}
