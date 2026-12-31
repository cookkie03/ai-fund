import assert from "node:assert/strict";
import { test } from "node:test";
import { readRoutes } from "../../src/api/reads.ts";
import { snapshot, testRuntime } from "../runtime/reads/fixtures.ts";

const runtime = testRuntime();
snapshot(runtime.db);
const app = readRoutes(() => runtime);

/** Calls the API and returns the status and the body. */
async function get(path: string): Promise<[number, any]> {
  const response = await app.request(path);
  return [response.status, await response.json()];
}

test("every read without required parameters answers on an empty office", async () => {
  const names = [
    "equity_history", "portfolio_summary", "positions", "allocation", "performance", "attribution", "risk_limits",
    "risk_limits_history", "risk_gate_rules", "broker_orders", "extractors", "settings", "agent_configs",
    "runtime_health", "backups", "tool_calls", "usage", "closed_trades", "agents", "health", "portfolio", "orders",
    "trades", "cycles", "chat", "proposals", "dossiers", "watchlist", "watchlist_activity", "inbox",
    "scheduled_tasks", "timeline", "news", "news_sources", "calendar", "bridge_conversations", "bridge_actions",
    "briefing",
  ];
  for (const name of names) assert.equal((await get(`/read/${name}`))[0], 200, name);
  assert.equal((await get("/health"))[1].account_label, "Test account");
});

test("names are read like Python read them, and unknown ones are a 404", async () => {
  assert.equal((await get("/read/Risk-Limits"))[0], 200);
  assert.deepEqual(await get("/read/secrets"), [404, { detail: "Read endpoint 'secrets' not found" }]);
  assert.deepEqual((await get("/read/constructor"))[0], 404);
  assert.deepEqual(await get("/read/ticker_state?ticker=AAPL"), [200, {}]);
});

test("missing things are a 404", async () => {
  for (const [path, detail] of [
    ["order?id=9", "Order not found"], ["cycle?cycle_id=9", "Cycle not found"], ["analysis_map?id=9", "Analysis not found"],
    ["dossier?ticker=ZZZ", "Dossier not found"], ["news_item?id=9", "News item not found"],
    ["trade_reviews?trade_id=9", "Closed trade not found"], ["bridge_conversation?id=9", "Bridge conversation not found"],
  ]) {
    assert.deepEqual(await get(`/read/${path}`), [404, { detail }]);
  }
});

test("invalid input is a 422 that says why", async () => {
  for (const [path, detail] of [
    ["chat_topics", "agent is required"], ["dossier", "ticker is required"], ["bridge_conversation", "id is required"],
    ["usage?from=2026-01-01T00:00:00", "Dates must include a timezone"],
    ["usage?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z", "from must precede to"],
  ]) {
    assert.deepEqual(await get(`/read/${path}`), [422, { detail }]);
  }
  for (const path of [
    "prompt", "annotations", "orders?limit=ten", "risk_limits_history?limit=501", "tool_calls?cycle=0",
    "broker_orders?status=closed", "closed_trades?result=even", "closed_trades?closed_from=yesterday",
    "performance?period=ZZ", "attribution?period=ZZ",
  ]) {
    assert.equal((await get(`/read/${path}`))[0], 422, path);
  }
});
