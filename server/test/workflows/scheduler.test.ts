import assert from "node:assert/strict";
import { test } from "node:test";

import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { haltTrading } from "../../src/execution/order-flow.ts";
import { getAgent, setAgentStatus } from "../../src/storage/office/agents.ts";
import {
  closeCycle, enqueueScheduledTask, getCycle, getScheduledTask, nextDueTs, openCycle,
} from "../../src/storage/office/cycles.ts";
import { queueTradeReview } from "../../src/storage/office/reviews.ts";
import { addWatchlist } from "../../src/storage/office/tickers.ts";
import { settled } from "../../src/workflows/context.ts";
import { reconcileOpenCycles } from "../../src/workflows/maintenance.ts";
import { ensureFixedMarketAnalystActivations } from "../../src/workflows/market-analyst.ts";
import { deliver, ingestExternalAlert, runOnce, stop } from "../../src/workflows/office.ts";
import { calls, createTestOffice, NOW, taskFor, write } from "./office-desk.ts";

type TestOffice = ReturnType<typeof createTestOffice>;

/** Schedules a task for a chat. */
const enqueue = (t: TestOffice, chat = "AAPL", reason = "check") =>
  enqueueScheduledTask(t.db, {
    agent: "portfolio_manager", chat, whenTs: "2026-06-01T10:00:00Z", source: "manual", reason,
  });
/** The time this many seconds after the start. */
const after = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
/** The statuses of the manual tasks. */
const statuses = (t: TestOffice) => t.column("SELECT status FROM scheduled_tasks WHERE source = 'manual' ORDER BY id");
/** The number of cycles. */
const cycles = (t: TestOffice) => t.column("SELECT COUNT(*) FROM cycles")[0];

/** Runs the scheduler once at this many seconds after the start. */
async function pass(t: TestOffice, seconds = 0) {
  t.time.now = after(seconds);
  const results = await runOnce(t.office, t.time.now);
  await settled(t.office);
  return results;
}

/** Makes the publication of one event type fail `times` times. */
function breakEvent(t: TestOffice, type: string, times: number): { failures: number } {
  const real = t.db.eventLog!;
  const broken = { failures: 0 };
  t.db.eventLog = {
    /** Saves an event, failing on purpose the first times for one type. */
    append(event) {
      if (event.type === type && broken.failures < times) {
        broken.failures += 1;
        throw new Error("disk I/O error");
      }
      return real.append(event);
    },
  };
  return broken;
}

test("a pass starts at most max_parallel cycles without waiting, and later ones use the freed slots", async () => {
  const t = createTestOffice();
  for (let i = 0; i < 5; i++) enqueue(t, `T${i}`);
  assert.equal((await runOnce(t.office, NOW)).length, 3);
  assert.deepEqual(t.column("SELECT COUNT(*) FROM cycles WHERE status = 'open'"), [3]);
  await settled(t.office);
  assert.equal((await pass(t)).length, 2);
  assert.deepEqual(t.column("SELECT COUNT(*) FROM cycles WHERE status = 'closed'"), [5]);
});

test("tasks of one ticker are merged into one delivery", async () => {
  const t = createTestOffice();
  const first = enqueue(t, "AAPL", "one");
  const second = enqueue(t, "AAPL", "two");
  assert.equal((await pass(t)).length, 1);
  assert.equal(getScheduledTask(t.db, first)!.status, "delivered");
  assert.deepEqual(
    [getScheduledTask(t.db, second)!.status, getScheduledTask(t.db, second)!.merged_into], ["merged", first],
  );
  assert.ok(t.events.since(0).some((event) => event.type === "task.merged"));
});

test("with every slot busy a task of an open ticker is still appended, a new ticker waits", async () => {
  const t = createTestOffice({ settings: officeSettingsSchema.parse({ max_parallel: 1 }) });
  const busy = openCycle(t.db, { ticker: "AAPL" });
  enqueue(t, "AAPL");
  enqueue(t, "MSFT");
  assert.deepEqual(await pass(t), [String(busy)]);
  assert.deepEqual(statuses(t), ["delivered", "pending"]);
  closeCycle(t.db, { cycleId: busy, outcome: "interrupted" });
  await pass(t);
  assert.deepEqual(statuses(t), ["delivered", "delivered"]);
});

test("a failed delivery is tried again after a growing delay", async () => {
  const t = createTestOffice();
  const id = enqueue(t);
  breakEvent(t, "task.delivered", 2);
  assert.deepEqual(await pass(t), []);
  assert.equal(nextDueTs(t.db), "2026-06-01T10:01:00Z");
  assert.deepEqual(await pass(t, 30), []);
  assert.deepEqual(await pass(t, 60), []);
  assert.equal(nextDueTs(t.db), "2026-06-01T10:03:00Z");
  assert.equal((await pass(t, 180)).length, 1);
  assert.equal(getScheduledTask(t.db, id)!.status, "delivered");
  assert.equal(cycles(t), 1);
});

test("a task that always fails stops after 8 attempts and the inbox says so", async () => {
  const t = createTestOffice();
  enqueue(t, "AAPL", "reason 0");
  enqueue(t, "AAPL", "reason 1");
  const broken = breakEvent(t, "task.delivered", 1000);
  for (let day = 0; day < 12; day++) await pass(t, day * 86_400);
  assert.equal(broken.failures, 8);
  assert.deepEqual(statuses(t), ["failed", "failed"]);
  const [item] = t.inbox("error");
  assert.match(item!, /^Task #1, #2 on AAPL .*reason 0.*disk I\/O error/);
});

test("a failure after the cycle opened leaves no cycle open", async () => {
  const t = createTestOffice();
  enqueue(t);
  breakEvent(t, "cycle.opened", 1);
  assert.deepEqual(await pass(t), []);
  assert.deepEqual(t.column("SELECT status FROM cycles"), ["closed"]);
  assert.equal((await pass(t, 60)).length, 1);
  assert.deepEqual(statuses(t), ["delivered"]);
});

test("a halted office delivers nothing", async () => {
  const t = createTestOffice();
  await haltTrading(t.office.flow);
  enqueue(t);
  assert.equal(await deliver(t.office, taskFor()), null);
  assert.deepEqual(await pass(t), []);
  assert.deepEqual(statuses(t), ["pending"]);
  assert.equal(cycles(t), 0);
});

test("a cycle cut by a stop stays open and is recovered at the next start", async () => {
  const t = createTestOffice({ script: () => (stop(t.office), { content: "late" }) });
  t.office.harness.close = () => {};
  const cycleId = await deliver(t.office, taskFor(), { wait: false });
  await settled(t.office);
  // The reply in course ends; the next run is refused and the cycle stays open.
  assert.equal(getCycle(t.db, cycleId as number)!.status, "open");
  assert.equal(getAgent(t.db, "ticker:AAPL")!.status, "idle");

  setAgentStatus(t.db, { agent: "portfolio_manager", status: "working" });
  assert.equal(reconcileOpenCycles(t.office).length, 1);
  assert.equal(getCycle(t.db, cycleId as number)!.outcome, "interrupted");
  assert.equal(getAgent(t.db, "portfolio_manager")!.status, "idle");
  assert.deepEqual(t.column("SELECT source FROM scheduled_tasks"), ["recovery"]);
  assert.ok(t.events.since(0).some((event) => event.type === "cycle.closed"));
});

test("the Market Analyst's message to the PM queues a task for the monitored ticker it names", async () => {
  const message = write("portfolio_manager", "Macro", "Good news for AAPL");
  const t = createTestOffice({ script: { market_analyst: [calls(message)] } });
  addWatchlist(t.db, { ticker: "AAPL" });
  addWatchlist(t.db, { ticker: "MA" });
  const task = taskFor({ agent: "market_analyst", chat: "tech_macro", source: "alert_calendar" });
  assert.equal(await deliver(t.office, task), "market_analyst_activated");
  assert.deepEqual(
    t.column("SELECT chat FROM scheduled_tasks WHERE source = 'market_message'"), ["AAPL"],
  );
  assert.equal(getAgent(t.db, "market_analyst")!.status, "idle");
  assert.equal(cycles(t), 0);
});

test("an external alert becomes a task of the PM due now", () => {
  const t = createTestOffice();
  const id = ingestExternalAlert(t.office, "price", "aapl", "Breakout above 180", { price: 182.5 });
  const task = getScheduledTask(t.db, id)!;
  assert.deepEqual(
    [task.agent, task.chat, task.source, task.when_ts],
    ["portfolio_manager", "AAPL", "alert_price", "2026-06-01T10:00:00Z"],
  );
});

test("the pre-market activation is scheduled once, on a trading day", () => {
  const t = createTestOffice();
  assert.equal(ensureFixedMarketAnalystActivations(t.office).length, 1);
  assert.equal(ensureFixedMarketAnalystActivations(t.office).length, 0);
  assert.deepEqual(t.column("SELECT when_ts FROM scheduled_tasks"), ["2026-06-02T09:00:00Z"]);
  const saturday = createTestOffice({ now: new Date("2026-06-06T01:00:00Z") });
  ensureFixedMarketAnalystActivations(saturday.office);
  assert.deepEqual(saturday.column("SELECT when_ts FROM scheduled_tasks"), ["2026-06-08T09:00:00Z"]);
});

test("a pass raises the database size alert", async () => {
  const t = createTestOffice({ settings: officeSettingsSchema.parse({ db_size_alert_mb: 1 }) });
  t.db.run("INSERT INTO blobs (hash, compressed) VALUES ('big', zeroblob(1100000))");
  await pass(t);
  assert.match(t.inbox("db_size")[0]!, /^DB size alert/);
});

test("a review task is delivered before it runs", async () => {
  const t = createTestOffice();
  const id = queueTradeReview(t.db, { tradeId: 7, ticker: "AAPL", nowTs: "2026-06-01T10:00:00Z" })!;
  t.db.run("UPDATE scheduled_tasks SET attempts = 20 WHERE id = ?", id);
  breakEvent(t, "task.delivered", 1);
  await pass(t);
  // A review never gives up, whatever its attempts.
  assert.equal(getScheduledTask(t.db, id)!.status, "pending");
});
