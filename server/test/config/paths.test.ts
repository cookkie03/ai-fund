import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { API_PORT, envValue } from "../../src/config/env.ts";
import { backupDir, dataDir, resolveDbPath } from "../../src/config/paths.ts";

/** An empty stand-in for the repository folder, so tests never see the real local data. */
const repository = () => mkdtempSync(join(tmpdir(), "ai-fund-"));

test("a value comes from the given mapping, else the fallback", () => {
  assert.equal(envValue(API_PORT, { AI_FUND_API_PORT: "9000" }), "9000");
  assert.equal(envValue(API_PORT, {}), undefined);
  assert.equal(envValue(API_PORT, {}, "8765"), "8765");
  assert.equal(envValue(API_PORT, { AI_FUND_API_PORT: "" }, "8765"), "");
});

test("old TRADING_AGENT names are not read", () => {
  const root = repository();
  const env = { TRADING_AGENT_API_PORT: "8765", TRADING_AGENT_DB: "/old/office.db" };
  assert.equal(envValue(API_PORT, env), undefined);
  assert.equal(resolveDbPath(env, root), join(root, "var", "ai-fund.db"));
});

test("explicit paths win", () => {
  const env = { AI_FUND_DATA_DIR: "/data", AI_FUND_DB: "/tmp/office.db", AI_FUND_BACKUP_DIR: "/copies" };
  assert.equal(dataDir(env), "/data");
  assert.equal(resolveDbPath(env), resolve("/tmp/office.db"));
  assert.equal(resolveDbPath({ AI_FUND_DB: ":memory:" }), ":memory:");
  assert.equal(backupDir("/data", env), "/copies");
  assert.equal(backupDir("/data", {}), "/data/backups");
});

test("the Docker volume keeps using trading-agent.db", () => {
  const root = repository();
  writeFileSync(join(root, "trading-agent.db"), "");
  assert.equal(resolveDbPath({ AI_FUND_DATA_DIR: root }), join(root, "trading-agent.db"));
});

test("a fresh install uses var; existing data in data/ keeps being used", () => {
  for (const file of ["trading-agent.db", "control.db"]) {
    const root = repository();
    assert.equal(dataDir({}, root), join(root, "var"));
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data", file), "");
    assert.equal(dataDir({}, root), join(root, "data"));
  }
});

test("the default data folder is inside the repository", () => {
  const root = resolve(import.meta.dirname, "../../..");
  assert.ok([join(root, "var"), join(root, "data")].includes(dataDir({})));
});
