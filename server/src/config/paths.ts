/** Where the product keeps its files: the data directory, the control DB and the account's office DB. */
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { logger } from "../log.ts";
import { BACKUP_DIR, DATA_DIR, DB, envValue, type Env } from "./env.ts";

const log = logger("config.paths");

const REPOSITORY_DIR = resolve(import.meta.dirname, "../../..");
export const DB_FILE = "ai-fund.db";
export const LEGACY_DB_FILE = "trading-agent.db"; // existing installs and the Docker volume still use it

let warned = false;

/** True when `path` is a regular file. */
export function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/**
 * The data directory: `AI_FUND_DATA_DIR`, else `<repository>/var`, or `<repository>/data` when that
 * one already holds a database from before the move.
 */
export function dataDir(env: Env = process.env, repositoryDir = REPOSITORY_DIR): string {
  const explicit = (envValue(DATA_DIR, env) ?? "").trim();
  if (explicit) return explicit;
  const current = join(repositoryDir, "var");
  const legacy = join(repositoryDir, "data");
  if (["control.db", LEGACY_DB_FILE].some((name) => isFile(join(legacy, name)))) {
    if (!warned) {
      warned = true;
      log.warning(`Local data found in ${legacy}: still using it; move it to ${current} to follow the new layout`);
    }
    return legacy;
  }
  return current;
}

/** Where automatic backups go: `AI_FUND_BACKUP_DIR`, or `backups/` in the data directory. */
export function backupDir(directory: string, env: Env = process.env): string {
  return (envValue(BACKUP_DIR, env) ?? "").trim() || join(directory, "backups");
}

/** The office database file: `AI_FUND_DB` (also `:memory:`), else the one in the data directory. */
export function resolveDbPath(env: Env = process.env, repositoryDir?: string): string {
  const path = envValue(DB, env);
  if (path) return path === ":memory:" ? path : resolve(path);
  const directory = dataDir(env, repositoryDir);
  const legacy = join(directory, LEGACY_DB_FILE);
  return isFile(legacy) ? legacy : join(directory, DB_FILE);
}
