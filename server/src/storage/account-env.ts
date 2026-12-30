/** The environment an account runs with, and the import of an installation from before accounts. */
import { join, resolve } from "node:path";
import { ACCOUNT_LABEL, DB, type Env } from "../config/env.ts";
import { isFile, LEGACY_DB_FILE } from "../config/paths.ts";
import { logger } from "../log.ts";
import { getDefaultLlmEndpoint, getSecret, listSecretLast4, setSecret, upsertLlmEndpoint } from "./control-secrets.ts";
import { createAccount, listAccounts, type AccountRow, type ControlStore } from "./control.ts";
import { runtimeEnv } from "./secrets.ts";

const log = logger("storage.account-env");

// These belong to one account: a leftover in the process variables must never reach it.
const ACCOUNT_ENV_KEYS = new Set([
  "ALPACA_API_KEY",
  "ALPACA_SECRET_KEY",
  "ALPACA_TRADING_URL",
  "LLM_BASE_URL",
  "LLM_API_KEY",
  "LLM_MODEL",
  DB,
  ACCOUNT_LABEL,
]);

/** The process variables without any account's ones, plus this account's keys, endpoint and database. */
export function accountEnv(store: ControlStore, account: AccountRow, processEnv: Env = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(processEnv)) {
    if (value !== undefined && !ACCOUNT_ENV_KEYS.has(name) && !name.startsWith("OPENBB_")) env[name] = value;
  }

  const brokerKey = getSecret(store, account.id, "broker", "api_key");
  const brokerSecret = getSecret(store, account.id, "broker", "secret_key");
  if (brokerKey) env.ALPACA_API_KEY = brokerKey;
  if (brokerSecret) env.ALPACA_SECRET_KEY = brokerSecret;
  if (account.broker_url) env.ALPACA_TRADING_URL = account.broker_url;

  const endpoint = getDefaultLlmEndpoint(store, account.id);
  if (endpoint) {
    env.LLM_BASE_URL = endpoint.base_url;
    env.LLM_MODEL = endpoint.model;
    const key = getSecret(store, account.id, "llm", endpoint.name);
    if (key) env.LLM_API_KEY = key;
  }

  // Vendor keys as OPENBB_<FIELD>, then custom keys under their own name (the API refuses reserved names).
  const secrets = listSecretLast4(store, account.id);
  for (const kind of ["vendor", "custom"] as const) {
    for (const secret of secrets.filter((item) => item.kind === kind)) {
      const value = getSecret(store, account.id, kind, secret.name);
      if (value) env[kind === "vendor" ? `OPENBB_${secret.name.toUpperCase()}` : secret.name] = value;
    }
  }

  env[DB] = account.db_path;
  env[ACCOUNT_LABEL] = account.name;
  return env;
}

/**
 * Adopts a `trading-agent.db` as the account "Main", only when there is no account yet, and imports
 * the broker and LLM values of the old environment once.
 */
export function migrateLegacyStore(store: ControlStore, processEnv: Env = process.env): AccountRow | null {
  const legacyDb = join(store.dataDir, LEGACY_DB_FILE);
  if (!isFile(legacyDb) || listAccounts(store).length > 0) return null;

  const env = runtimeEnv(processEnv);
  /** An environment variable without outer spaces, "" when not set. */
  const value = (name: string) => (env[name] ?? "").trim();

  // All or nothing: a half-imported account would never be completed.
  const account = store.db.transaction(() => {
    const created = createAccount(store, "Main", "alpaca", value("ALPACA_TRADING_URL") || null, resolve(legacyDb));
    if (value("ALPACA_API_KEY")) setSecret(store, created.id, "broker", "api_key", value("ALPACA_API_KEY"));
    if (value("ALPACA_SECRET_KEY")) setSecret(store, created.id, "broker", "secret_key", value("ALPACA_SECRET_KEY"));
    const baseUrl = value("LLM_BASE_URL");
    if (baseUrl) {
      // The endpoint is named after its host, for example "openrouter.ai".
      const host = URL.canParse(baseUrl) ? new URL(baseUrl).hostname.replace(/^\[|\]$/g, "") : "";
      const name = host || "llm";
      upsertLlmEndpoint(store, created.id, name, baseUrl, value("LLM_MODEL"), true);
      if (value("LLM_API_KEY")) setSecret(store, created.id, "llm", name, value("LLM_API_KEY"));
    }
    return created;
  });

  log.info(`First account migration: adopted ${legacyDb} as account ${account.id} (${account.name})`);
  return account;
}
