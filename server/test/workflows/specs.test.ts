import assert from "node:assert/strict";
import { test } from "node:test";

import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { insertPromptVersion } from "../../src/storage/office/versions.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";
import { buildAgentSpec } from "../../src/workflows/agent-specs.ts";

const env = { LLM_MODEL: "account-model", LLM_BASE_URL: "https://llm.example/v1" };

test("an agent left on default runs with the account's endpoint, model and prompt", () => {
  const spec = buildAgentSpec("ticker:AAPL", officeSettingsSchema.parse({}), env);
  assert.deepEqual([spec.model, spec.endpoint], ["account-model", "https://llm.example/v1"]);
  assert.ok(spec.systemPrompt);
  assert.ok(spec.promptHash);
});

test("a prompt edited in the cockpit wins over the file", () => {
  const db = openOfficeDb(":memory:");
  insertPromptVersion(db, { agent: "bridge", actor: "luca", reason: "test", text: "Edited prompt" });
  assert.equal(buildAgentSpec("bridge", officeSettingsSchema.parse({}), {}, db).systemPrompt, "Edited prompt");
});

test("an unconfigured agent without a prompt still gets a spec", () => {
  const spec = buildAgentSpec("ghost_agent", officeSettingsSchema.parse({ agents: {} }), env);
  assert.deepEqual([spec.model, spec.systemPrompt], ["account-model", ""]);
});
