/** The `secrets.env` file of installations from before accounts: read once, to import its keys. */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DB, envValue, SECRETS_PATH, type Env } from "../config/env.ts";
import { dataDir } from "../config/paths.ts";

/** `AI_FUND_SECRETS_PATH`, else `secrets.env` next to the database. */
export function defaultSecretsPath(env: Env = process.env): string {
  const explicit = (envValue(SECRETS_PATH, env) ?? "").trim();
  if (explicit) return explicit;
  const db = (envValue(DB, env) ?? "").trim();
  if (db && db !== ":memory:") return join(dirname(resolve(db)), "secrets.env");
  return join(resolve(dataDir(env)), "secrets.env");
}

/** `base` overlaid with the keys saved in the old file, which win (ADR 0006). */
export function runtimeEnv(base: Env = process.env): Env {
  return { ...base, ...readEnvFile(defaultSecretsPath(base)) };
}

/** The non-empty `NAME=value` lines. A missing file is empty; an unreadable one is an error. */
function readEnvFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const equals = line.indexOf("=");
    if (line.startsWith("#") || equals < 0) continue;
    const value = line.slice(equals + 1).trim().replace(/^['"]+|['"]+$/g, "");
    if (value) values[line.slice(0, equals).trim()] = value;
  }
  return values;
}
