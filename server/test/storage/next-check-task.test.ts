import assert from "node:assert/strict";
import { test } from "node:test";
import { type NewEvent, openOfficeDb } from "../../src/storage/office-db.ts";
import { ensureNextCheckTask, getScheduledTask, markScheduledTask } from "../../src/storage/office/cycles.ts";

/** A test database with recorded events. */
function open() {
  const db = openOfficeDb(":memory:");
  const events: NewEvent[] = [];
  db.eventLog = { append: (event) => events.push(event) };
  return { db, events };
}

test("a next check date becomes one agent task per ticker and day", () => {
  const { db, events } = open();
  const id = ensureNextCheckTask(db, " aapl ", "2026-01-07", "Check after earnings")!;
  const task = getScheduledTask(db, id)!;
  assert.deepEqual(
    [task.agent, task.chat, task.source, task.when_ts, task.reason],
    ["portfolio_manager", "AAPL", "agent", "2026-01-07T00:00:00Z", "Check after earnings"],
  );
  assert.deepEqual(JSON.parse(task.data_json), { ticker: "AAPL", next_check_date: "2026-01-07" });
  assert.equal(ensureNextCheckTask(db, "AAPL", new Date("2026-01-07T15:00:00Z")), id);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, "task.enqueued");

  markScheduledTask(db, { taskId: id, status: "delivered" });
  assert.notEqual(ensureNextCheckTask(db, "AAPL", "2026-01-07"), id);
});

test("text without a time zone is UTC, and the reason has a default", () => {
  const { db } = open();
  const id = ensureNextCheckTask(db, "MSFT", "2026-01-07T09:30:00", "  ")!;
  assert.equal(getScheduledTask(db, id)!.when_ts, "2026-01-07T09:30:00Z");
  assert.equal(getScheduledTask(db, id)!.reason, "Next check on MSFT");
});

test("no date or an unreadable one creates nothing", () => {
  const { db, events } = open();
  for (const value of [null, "", "soon", "2026-02-30", "2026-13-01"]) {
    assert.equal(ensureNextCheckTask(db, "AAPL", value), null, String(value));
  }
  assert.equal(events.length, 0);
});
