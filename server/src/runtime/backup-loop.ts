/** The timer of the automatic backups of the whole data directory, whatever the accounts are doing. */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { errorText, logger } from "../log.ts";
import { backUpAndThin, KEEP, listSets, NAME_PATTERN } from "../storage/backup-sets.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { addInbox, deleteBackupRecord, insertBackupRecord, listBackupRecords, listInbox } from "../storage/office/versions.ts";

const log = logger("runtime.backup-loop");

export const RETRY_AFTER_MS = 3_600_000;

/**
 * Makes a backup set when the newest one is old enough, records it in every running account and reports
 * a failure in their inbox. `databases` are those of the running accounts.
 */
export function createBackupLoop(dataDir: string, folder: string, databases: () => OfficeDb[]) {
  let timer: NodeJS.Timeout | null = null;

  /** Makes a copy if it is due; returns how long to wait before the next check. */
  function runOnce(now: Date): number {
    const interval = KEEP[0].every;
    let made: string;
    try {
      const latest = listSets(folder).at(-1);
      const age = latest ? now.getTime() - latest.time.getTime() : interval;
      if (age < interval) return Math.min(interval - age, interval);
      made = backUpAndThin(dataDir, folder, now).path;
    } catch (error) {
      log.error("Automatic backup failed", error);
      reportFailure(error);
      return RETRY_AFTER_MS;
    }
    log.info(`Automatic backup made: ${made}`);
    updateRecords(made);
    return interval;
  }

  /** Makes the backup list of each running account match the sets that exist. */
  function updateRecords(made: string): void {
    for (const db of databases()) {
      try {
        const sizeBytes = readdirSync(made).reduce((total, file) => total + statSync(join(made, file)).size, 0);
        const existing = new Set(listSets(folder).map((set) => set.path));
        db.transaction(() => {
          insertBackupRecord(db, { name: made.slice(folder.length + 1), sizeBytes });
          for (const { name } of listBackupRecords(db, 1000)) {
            if (NAME_PATTERN.test(name) && !existing.has(join(folder, name))) deleteBackupRecord(db, name);
          }
        });
      } catch (error) {
        log.error(`Backup list of ${db.path} not updated`, error);
      }
    }
  }

  /** One unread inbox message per account, until it is read. */
  function reportFailure(failure: unknown): void {
    for (const db of databases()) {
      try {
        if (listInbox(db, true, 1000).some((message) => message.kind === "backup_error")) continue;
        const text = `Automatic backup failed: ${errorText(failure)}. Older copies are kept.`;
        addInbox(db, { kind: "backup_error", text });
      } catch (error) {
        log.error(`Backup failure not reported in the inbox of ${db.path}`, error);
      }
    }
  }

  // A copy is synchronous and the next timer is set only after it, so two copies never overlap.
  function schedule(delayMs: number): void {
    timer = setTimeout(() => {
      let wait = RETRY_AFTER_MS;
      try {
        wait = runOnce(new Date());
      } catch (error) {
        log.error("The backup loop failed", error);
      }
      schedule(wait);
    }, delayMs);
    timer.unref();
  }

  return {
    runOnce,
    /** Copies at once if due, then on schedule; a second call changes nothing. */
    start(): void {
      if (!timer) schedule(0);
    },
    /** Cancels the next scheduled backup. */
    stop(): void {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    isRunning: (): boolean => timer !== null,
  };
}
