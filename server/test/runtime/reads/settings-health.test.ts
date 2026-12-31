import assert from "node:assert/strict";
import { test } from "node:test";
import { officeSettingsSchema } from "../../../src/config/office-settings.ts";
import { extractors } from "../../../src/runtime/reads/extractors.ts";
import { backups, health, runtimeHealth } from "../../../src/runtime/reads/health.ts";
import { agentConfigs, prompt, promptHistory, settings } from "../../../src/runtime/reads/settings.ts";
import { FakeBroker } from "../../brokers/fake-broker.ts";
import { insert, openTrade, testRuntime } from "./fixtures.ts";

const TS = "2026-06-10T12:00:00Z";

/** Saves a settings version. */
function saved(runtime: ReturnType<typeof testRuntime>, after: object): void {
  insert(runtime.db, "settings_versions", {
    version: 1, ts: TS, actor: "me", reason: "r", before_json: "{}", after_json: JSON.stringify(after),
  });
}

/** The setting with this key in the settings answer. */
const item = (read: ReturnType<typeof settings>, key: string) =>
  read.sections.flatMap((section) => section.items).find((one: any) => one.key === key) as any;

test("settings show what is saved, what is in force and what waits for a restart", () => {
  const runtime = testRuntime();
  const start = settings(runtime);
  assert.deepEqual([start.version, start.pending_restart], [0, []]);
  assert.deepEqual([item(start, "agents.bridge.model").value, item(start, "agents.bridge.daily_budget_usd").value],
    ["default", 10]);
  assert.ok(start.sections.flatMap((section) => section.items).some((one: any) => one.type === "list"));
  assert.ok(start.sections.flatMap((section) => section.items).some((one: any) => one.type === "map"));

  saved(runtime, { approval_mode: "manual", "market.bar_timeframe": "1d" });
  const changed = settings(runtime);
  const restart = changed.pending_restart;
  assert.ok(restart.includes("market.bar_timeframe"));
  const bar = item(changed, "market.bar_timeframe");
  assert.deepEqual([bar.value, bar.running, bar.default, bar.overridden], ["1d", "1h", "1h", true]);
  assert.equal(item(changed, "approval_mode").value, "manual");
});

test("no read gives away a secret of the environment", async () => {
  const runtime = testRuntime({ env: { OPENAI_API_KEY: "sk-very-secret", AI_FUND_MODEL: "gpt" } });
  const answers = [settings(runtime), agentConfigs(runtime), await runtimeHealth(runtime)];
  assert.ok(!JSON.stringify(answers).includes("sk-very-secret"));
});

test("prompts come from the saved version or the file", () => {
  const runtime = testRuntime();
  for (const agent of ["portfolio_manager", "ticker_agent", "subagent", "trade_review"]) {
    const found = prompt(runtime, { agent });
    assert.deepEqual([found.is_default, found.version, found.reason], [true, 0, "Default file prompt"]);
  }
  assert.throws(() => prompt(runtime, { agent: "nobody" }));
  insert(runtime.db, "prompt_versions", {
    agent: "bridge", version: 1, ts: TS, actor: "me", reason: "shorter", text: "Be brief", chars: 8,
  });
  assert.deepEqual([prompt(runtime, { agent: "bridge" }).text, prompt(runtime, { agent: "bridge" }).is_default],
    ["Be brief", false]);
  assert.deepEqual(promptHistory(runtime, { agent: "bridge" }),
    [{ version: 1, ts: TS, actor: "me", reason: "shorter", chars: 8 }]);
});

test("health reports the jobs, the broker and the last agent run", async () => {
  const runtime = testRuntime({
    status: () => ({
      brokerConfigured: true, streamConnected: true, streamError: null,
      nextRuns: { sync: "2026-06-10T16:00:00Z" },
    }),
  });
  const { db } = runtime;
  insert(db, "events", { ts: TS, type: "job.ran", actor: "s", subject: "job:sync", payload: "{}" });
  insert(db, "events", { ts: TS, type: "job.finished", actor: "s", subject: "job:sync", payload: '{"error":"late"}' });
  insert(db, "events", { ts: TS, type: "agent.run_finished", actor: "a", payload: '{"status":"ok"}' });
  insert(db, "backup_records", { name: "a.db", ts: TS, size_bytes: 5 });

  assert.equal(health(runtime as never).account_label, "Test account");
  const report = await runtimeHealth(runtime);
  assert.deepEqual(report.jobs, [
    { name: "sync", last_run_ts: TS, last_status: "error", last_error: "late", next_run_ts: "2026-06-10T16:00:00Z" },
  ]);
  assert.deepEqual(report.broker, { ok: true, detail: "Equity: 100000.0" });
  assert.equal(report.llm.ok, true);
  assert.deepEqual(backups(runtime), [{ name: "a.db", ts: TS, size_bytes: 5 }]);
});

test("a broker that does not answer is shown as failed, with the reason", async () => {
  const broker = new FakeBroker();
  broker.getAccount = async () => {
    throw new Error("unauthorized");
  };
  const report = await runtimeHealth(testRuntime({ broker }));
  assert.deepEqual(report.broker, { ok: false, detail: "unauthorized" });
  assert.equal((await runtimeHealth(testRuntime({ broker: null }))).broker.ok, false);
});

test("extractors say when each kind is due and why it is paused", () => {
  const runtime = testRuntime({ settingsAtStart: officeSettingsSchema.parse({}) });
  const { db } = runtime;
  openTrade(db);
  insert(db, "watchlist", { ticker: "AAPL", added_ts: TS });
  /** Saves a system state value. */
  const state = (key: string, value: object) => insert(db, "system_state", { key, value: JSON.stringify(value), updated_ts: TS });
  state("extractor.attempts", { "news|AAPL": TS });
  state("extractor.backoff.earnings", { until: "2026-06-11T00:00:00Z", error: "429" });
  state("extractor.errors", { ratios: "boom" });

  const rows = Object.fromEntries(extractors(runtime).map((row) => [row.kind, row]));
  assert.deepEqual([rows.news!.next_due, rows.news!.tickers, rows.news!.missing],
    ["2026-06-10T12:15:00Z", 1, ["AAPL"]]);
  assert.deepEqual([rows.earnings!.paused_until, rows.earnings!.last_error], ["2026-06-11T00:00:00Z", "429"]);
  assert.equal(rows.ratios!.last_error, "boom");
  assert.equal(rows.macro_series!.tickers, null);
});
