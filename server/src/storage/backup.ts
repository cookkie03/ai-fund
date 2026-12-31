/** Backup of one account database made by hand; the automatic ones are in `backup-sets.ts`. */
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir } from "../config/paths.ts";
import type { Database } from "./database.ts";

/**
 * Copies the open database into `backups/` next to it. These copies are never deleted by the
 * program. The caller records the result in the backup list.
 */
export function createDbBackup(db: Database, backupDir?: string): { name: string; size_bytes: number } {
  const folder = backupDir ?? join(db.path === ":memory:" ? dataDir() : dirname(db.path), "backups");
  mkdirSync(folder, { recursive: true });
  // UTC, as backup_YYYYMMDD_HHMMSS_microseconds.db
  const [date, time, millis] = new Date().toISOString().replace(/[-:Z]/g, "").split(/[T.]/);
  const name = `backup_${date}_${time}_${millis}000.db`;
  const path = join(folder, name);
  closeSync(openSync(path, "wx", 0o600)); // private before any data is written
  db.run("VACUUM INTO ?", path);
  return { name, size_bytes: statSync(path).size };
}
