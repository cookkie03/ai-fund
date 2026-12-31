/** Automatic backups: sets of every account database, control.db and master.key, fewer as they get older. */
import {
  chmodSync, closeSync, copyFileSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statfsSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isFile } from "../config/paths.ts";
import { Database } from "./database.ts";
import { decryptToken } from "./secret-crypto.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Keep one copy every `every` for `period`. A new copy is made at the first interval. */
export const KEEP = [
  { every: 6 * HOUR, period: 2 * DAY },
  { every: DAY, period: 14 * DAY },
  { every: 7 * DAY, period: 60 * DAY },
  { every: 30 * DAY, period: 365 * DAY },
] as const;

/** Only folders with exactly this name are ever deleted. */
export const NAME_PATTERN = /^auto_\d{8}T\d{6}Z$/;
const PARTIAL = ".partial";

/** The copy cannot be made or cannot be trusted. */
export class BackupError extends Error {}

export type BackupSet = { time: Date; path: string };

/** The complete automatic sets in `folder`, oldest first. */
export function listSets(folder: string): BackupSet[] {
  if (!isDirectory(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => NAME_PATTERN.test(entry.name) && entry.isDirectory())
    .map((entry) => ({ time: timeOf(entry.name), path: join(folder, entry.name) }))
    .sort((a, b) => a.time.getTime() - b.time.getTime());
}

/**
 * The copies no rule of `KEEP` needs; the newest is never one of them. Each rule cuts time into
 * slots and keeps the oldest copy of each, so the copy chosen today is still chosen tomorrow.
 */
export function copiesToDelete(times: Date[], now: Date): Date[] {
  if (times.length === 0) return [];
  const sorted = times.map((time) => time.getTime()).sort((a, b) => a - b);
  const keep = new Set([sorted.at(-1)!]);
  for (const { every, period } of KEEP) {
    const slots = new Map<number, number>();
    for (const time of sorted) {
      const slot = Math.floor(time / every);
      if (!slots.has(slot)) slots.set(slot, time);
    }
    for (const time of slots.values()) if (now.getTime() - time <= period) keep.add(time);
  }
  return times.filter((time) => !keep.has(time.getTime()));
}

/** Makes and checks one set. It gets its final name only when it is complete and good. */
export function createSet(dataDir: string, folder: string, now: Date, freeBytes = freeSpace): string {
  const latest = listSets(folder).at(-1);
  const known: Record<string, string> = latest
    ? JSON.parse(readFileSync(join(latest.path, "manifest.json"), "utf8"))
    : {};

  const control = join(dataDir, "control.db");
  if (!isFile(control)) throw new BackupError(`control.db is missing: ${control}`);
  const originals: Record<string, string> = { "control.db": realpathSync(control) };
  for (const account of withDatabase(control, (db) => db.all("SELECT id, db_path FROM accounts"))) {
    const name = `${account.id}.db`;
    if (isFile(account.db_path)) originals[name] = realpathSync(account.db_path);
    else if (name in known) {
      throw new BackupError(`The database of account ${account.id} is missing: ${account.db_path}`);
    } // otherwise the account was never started: it has no database yet
  }

  // A full disk would stop the engine too: leave at least as much free space as the copy takes.
  let size = 0;
  for (const path of Object.values(originals)) {
    for (const file of readdirSync(dirname(path))) {
      if (file.startsWith(basename(path))) size += statSync(join(dirname(path), file)).size;
    }
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (freeBytes(folder) < 2 * size) throw new BackupError(`Not enough free space in ${folder}`);

  const final = join(folder, `auto_${now.toISOString().replace(/[-:]|\.\d{3}/g, "")}`);
  const partial = final + PARTIAL;
  mkdirSync(partial, { mode: 0o700 });
  for (const [name, original] of Object.entries(originals)) copyDatabase(original, join(partial, name));
  const key = join(dataDir, "master.key");
  if (isFile(key)) {
    originals["master.key"] = realpathSync(key);
    copyFileSync(originals["master.key"], join(partial, "master.key"));
  }
  writeFileSync(join(partial, "manifest.json"), JSON.stringify(originals, null, 2));
  for (const file of readdirSync(partial)) chmodSync(join(partial, file), 0o600);
  checkKey(partial);
  renameSync(partial, final);
  return final;
}

/** Makes a new set and, only if it is good, deletes those no longer needed. */
export function backUpAndThin(dataDir: string, folder: string, now: Date): { path: string; deleted: string[] } {
  if (isDirectory(folder)) {
    for (const name of readdirSync(folder)) {
      if (name.endsWith(PARTIAL) && NAME_PATTERN.test(name.slice(0, -PARTIAL.length))) remove(join(folder, name));
    }
  }
  const path = createSet(dataDir, folder, now);
  const sets = listSets(folder);
  const doomed = new Set(copiesToDelete(sets.map((set) => set.time), now));
  const deleted: string[] = [];
  for (const set of sets.filter((item) => doomed.has(item.time))) {
    // Renamed first: a deletion stopped halfway must not look like a good set.
    renameSync(set.path, set.path + PARTIAL);
    remove(set.path + PARTIAL);
    deleted.push(basename(set.path));
  }
  return { path, deleted };
}

/** The time written in a backup folder name; throws BackupError when unreadable. */
function timeOf(name: string): Date {
  const time = new Date(name.replace(/^auto_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
  if (Number.isNaN(time.getTime())) throw new BackupError(`Unreadable backup folder name: ${name}`);
  return time;
}

/** True when the path exists and is a folder. */
function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The free bytes on the disk that holds the folder. */
function freeSpace(folder: string): number {
  const stats = statfsSync(folder);
  return stats.bavail * stats.bsize;
}

/** Deletes a file or folder; does nothing when it is missing. */
function remove(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** Opens a database, runs the work on it and always closes it. */
function withDatabase<T>(path: string, work: (db: Database) => T): T {
  const db = new Database(path);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** Copies a database that may be in use, then checks the copy. */
function copyDatabase(source: string, target: string): void {
  closeSync(openSync(target, "wx", 0o600));
  withDatabase(source, (db) => db.run("VACUUM INTO ?", target));
  const result = withDatabase(target, (db) => db.get("PRAGMA integrity_check")?.integrity_check);
  if (result !== "ok") throw new BackupError(`The copy of ${basename(source)} is damaged: ${result}`);
}

/** The copied key must open every secret in the copied control.db. */
function checkKey(copy: string): void {
  const secrets = withDatabase(join(copy, "control.db"), (db) => db.all("SELECT value_encrypted FROM account_secrets"));
  if (secrets.length === 0) return;
  try {
    const key = readFileSync(join(copy, "master.key"), "utf8");
    for (const secret of secrets) decryptToken(key, secret.value_encrypted);
  } catch (error) {
    throw new BackupError("master.key does not open the saved keys", { cause: error });
  }
}
