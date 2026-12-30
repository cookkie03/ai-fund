/** The synthetic office: every read has something to show, and a second start does not seed again. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { startSyntheticHost } from "../../dev/host.ts";
import { READS } from "../../src/api/reads.ts";
import { createClient } from "../../src/client.ts";
import { DATA_DIR } from "../../src/config/env.ts";
import { tempDir } from "../api/fixtures.ts";

/** Starts the synthetic office on a folder; `read` asks one read of the seeded account. */
async function start(t: TestContext, directory: string) {
  const host = await startSyntheticHost({ dataDir: directory, port: 0, stepSeconds: 0 });
  let stopped = false;
  /** Stops the office once. */
  const stop = async () => {
    if (!stopped) await host.stop();
    stopped = true;
  };
  t.after(stop);
  const url = `http://127.0.0.1:${host.port}`;
  const client = createClient({ url, env: { [DATA_DIR]: directory }, account: "acc_1" });
  return { ...host, stop, read: (name: string) => client.read(name) };
}

// Reads that answer with one object, or that need a parameter and are asked for in their own test.
const LISTS = [
  "equity_history", "positions", "risk_limits_history", "risk_gate_rules", "broker_orders", "extractors",
  "agent_configs", "backups", "tool_calls", "closed_trades", "agents", "orders", "trades", "cycles", "proposals",
  "dossiers", "watchlist", "watchlist_activity", "inbox", "scheduled_tasks", "news", "news_sources", "calendar",
  "bridge_conversations", "bridge_actions",
];

test("every read without a parameter answers, and the lists are not empty", async (t) => {
  const { read, supervisor } = await start(t, tempDir());
  assert.deepEqual(["acc_1", "acc_2"].map((id) => supervisor.get(id)?.status), ["running", "running"]);
  let answered = 0;
  for (const [name, entry] of Object.entries(READS)) {
    if (!entry.schema.safeParse({}).success) continue;
    let answer: any;
    try {
      answer = await read(name);
    } catch (error) {
      // These reads say which parameter or record they miss.
      assert.ok(["not_found", "invalid_input"].includes((error as { code: string }).code), `${name}: ${error}`);
      continue;
    }
    answered += 1;
    if (!LISTS.includes(name)) continue;
    const list = Array.isArray(answer) ? answer : Object.values(answer).find(Array.isArray);
    assert.ok((list as unknown[] | undefined)?.length, `${name} is empty`);
  }
  assert.ok(answered > LISTS.length);
});

test("the briefing has every kind of item and the Bridge its pending action", async (t) => {
  const { read } = await start(t, tempDir());
  const briefing = await read("briefing");
  assert.ok(briefing.summary_text);
  assert.ok(briefing.portfolio);
  const kinds = new Set(briefing.items.map((item: { type: string }) => item.type));
  const expected = [
    "trade", "order_pending", "proposal_pending", "proposal_decided", "alert", "halt", "resume", "dossier",
    "agent_error", "risk_limits",
  ];
  assert.deepEqual(expected.filter((kind) => !kinds.has(kind)), []);
  const statuses = (await read("bridge_actions")).map((action: { status: string }) => action.status).sort();
  assert.deepEqual(statuses, ["dismissed", "executed", "failed", "pending"]);
});

test("a second start keeps the data as it was", async (t) => {
  const directory = tempDir();
  const first = await start(t, directory);
  /** How many rows the scenario wrote in the tables it fills once. */
  const counts = (db: { get: (sql: string) => any }) =>
    ["news", "bridge_conversations", "watchlist", "dossier_versions"]
      .map((table) => db.get(`SELECT COUNT(*) AS n FROM ${table}`).n);
  const before = counts(first.supervisor.firstRunning()!.db);
  await first.stop();
  const second = await start(t, directory);
  const db = second.supervisor.firstRunning()!.db;
  assert.deepEqual(counts(db).slice(0, 3), before.slice(0, 3));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM settings_versions WHERE actor = 'luca'")!.n, 3);
});
