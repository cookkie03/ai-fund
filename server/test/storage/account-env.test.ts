import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountEnv, migrateLegacyStore } from "../../src/storage/account-env.ts";
import { getDefaultLlmEndpoint, getSecret, setSecret, upsertLlmEndpoint } from "../../src/storage/control-secrets.ts";
import { createAccount, listAccounts, openControlStore } from "../../src/storage/control.ts";

/** A new control database in a temporary folder. */
const open = () => openControlStore(mkdtempSync(join(tmpdir(), "ai-fund-")));

test("an account sees its own keys and never a process leftover", () => {
  const store = open();
  const account = createAccount(store, "Iso", "alpaca", "https://paper-api.alpaca.markets", "/data/iso.db");
  setSecret(store, account.id, "broker", "api_key", "AK-ACC");
  setSecret(store, account.id, "broker", "secret_key", "SK-ACC");
  upsertLlmEndpoint(store, account.id, "openrouter", "https://openrouter.ai/api/v1", "free", true);
  setSecret(store, account.id, "llm", "openrouter", "LLM-ACC");
  setSecret(store, account.id, "vendor", "fmp_api_key", "VENDOR-ACC");
  setSecret(store, account.id, "custom", "MY_KEY", "CUSTOM-ACC");

  const env = accountEnv(store, account, {
    PATH: "/bin", ALPACA_API_KEY: "LEAK", ALPACA_SECRET_KEY: "LEAK", LLM_BASE_URL: "LEAK",
    OPENBB_FMP_API_KEY: "LEAK", OPENBB_OTHER: "LEAK", AI_FUND_DB: "LEAK", MY_KEY: "LEAK",
  });
  assert.deepEqual(env, {
    PATH: "/bin",
    ALPACA_API_KEY: "AK-ACC",
    ALPACA_SECRET_KEY: "SK-ACC",
    ALPACA_TRADING_URL: "https://paper-api.alpaca.markets",
    LLM_BASE_URL: "https://openrouter.ai/api/v1",
    LLM_MODEL: "free",
    LLM_API_KEY: "LLM-ACC",
    OPENBB_FMP_API_KEY: "VENDOR-ACC",
    MY_KEY: "CUSTOM-ACC",
    AI_FUND_DB: "/data/iso.db",
    AI_FUND_ACCOUNT_LABEL: "Iso",
  });
});

test("an account without keys gets none", () => {
  const store = open();
  const account = createAccount(store, "Empty", "alpaca", null, "/data/empty.db");
  assert.deepEqual(accountEnv(store, account, { LLM_API_KEY: "LEAK" }), {
    AI_FUND_DB: "/data/empty.db",
    AI_FUND_ACCOUNT_LABEL: "Empty",
  });
});

test("an old installation becomes the first account once, saved keys winning", () => {
  const store = open();
  const legacy = join(store.dataDir, "trading-agent.db");
  const env = {
    AI_FUND_DATA_DIR: store.dataDir,
    ALPACA_TRADING_URL: "https://paper-api.alpaca.markets",
    ALPACA_API_KEY: "FROM-ENV",
    ALPACA_SECRET_KEY: " MIG-SECRET ",
    LLM_BASE_URL: "https://openrouter.ai/api/v1",
    LLM_API_KEY: "MIG-LLM",
    LLM_MODEL: "openrouter/free",
  };
  assert.equal(migrateLegacyStore(store, env), null); // no old database
  writeFileSync(legacy, "legacy-sqlite");
  writeFileSync(join(store.dataDir, "secrets.env"), "ALPACA_API_KEY=MIG-KEY\n");

  const account = migrateLegacyStore(store, env)!;
  assert.equal(account.name, "Main");
  assert.equal(account.db_path, legacy);
  assert.equal(getSecret(store, account.id, "broker", "api_key"), "MIG-KEY");
  assert.equal(getSecret(store, account.id, "broker", "secret_key"), "MIG-SECRET");
  assert.equal(getDefaultLlmEndpoint(store, account.id)?.name, "openrouter.ai");
  assert.equal(getSecret(store, account.id, "llm", "openrouter.ai"), "MIG-LLM");
  assert.equal(migrateLegacyStore(store, env), null);
  assert.equal(listAccounts(store).length, 1);
});
