import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSecretsPath, runtimeEnv } from "../../src/storage/secrets.ts";

/** A new temporary folder. */
const folder = () => mkdtempSync(join(tmpdir(), "ai-fund-"));

test("the old file sits next to the database unless overridden", () => {
  const cases: [Record<string, string>, string][] = [
    [{ AI_FUND_DB: "/vol/trading-agent.db" }, "/vol/secrets.env"],
    [{ AI_FUND_DB: "/vol/trading-agent.db", AI_FUND_SECRETS_PATH: "/elsewhere.env" }, "/elsewhere.env"],
    [{ AI_FUND_DATA_DIR: "/vol" }, "/vol/secrets.env"],
    [{ AI_FUND_DB: ":memory:", AI_FUND_DATA_DIR: "/vol" }, "/vol/secrets.env"],
  ];
  for (const [env, path] of cases) assert.equal(defaultSecretsPath(env), path);
});

test("saved keys win over the environment; without the file nothing changes", () => {
  const dir = folder();
  const env = { AI_FUND_DB: join(dir, "trading-agent.db"), ALPACA_API_KEY: "from-env", OTHER: "kept" };
  assert.deepEqual(runtimeEnv(env), env);
  writeFileSync(
    join(dir, "secrets.env"),
    "# comment\nALPACA_API_KEY='from-cockpit'\n\nLLM_API_KEY = \"llm=key\"\nOTHER=\nnonsense\n",
  );
  assert.deepEqual(runtimeEnv(env), { ...env, ALPACA_API_KEY: "from-cockpit", LLM_API_KEY: "llm=key" });
});

test("an unreadable file is an error, not an empty one", () => {
  const dir = folder();
  mkdirSync(join(dir, "secrets.env"));
  assert.throws(() => runtimeEnv({ AI_FUND_DATA_DIR: dir }), /EISDIR/);
});
