import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cancelsOrders, haltedSince, haltSystem, isHalted, resumeSystem } from "../../src/execution/system-halt.ts";
import { type NewEvent, openOfficeDb } from "../../src/storage/office-db.ts";
import { listInbox } from "../../src/storage/office/versions.ts";

/** A test database with recorded events. */
function open(path = ":memory:") {
  const db = openOfficeDb(path);
  const events: NewEvent[] = [];
  db.eventLog = { append: (event) => events.push(event) };
  return { db, events };
}

test("halt and resume change the flag, with inbox entries and events", async () => {
  const { db, events } = open();
  assert.equal(isHalted(db), false);
  assert.equal(haltedSince(db), "");
  await haltSystem(db);
  assert.equal(isHalted(db), true);
  assert.equal(cancelsOrders(db), true);
  assert.ok(haltedSince(db));
  resumeSystem(db);
  assert.equal(isHalted(db), false);
  assert.equal(cancelsOrders(db), false);
  assert.deepEqual(listInbox(db).map((row) => row.kind).sort(), ["halt", "resume"]);
  assert.deepEqual(events.map((e) => [e.type, e.payload]), [
    ["halt.changed", { halted: true, cancel_open: true }],
    ["halt.changed", { halted: false }],
  ]);
});

test("the flag is saved before any order is cancelled", async () => {
  const { db } = open();
  let haltedWhileCancelling = false;
  const running = haltSystem(db, { cancelOrders: async () => { haltedWhileCancelling = isHalted(db); } });
  assert.equal(isHalted(db), true); // already saved before the first await
  await running;
  assert.equal(haltedWhileCancelling, true);
});

test("a halt that keeps the open orders cancels nothing", async () => {
  const { db } = open();
  let calls = 0;
  await haltSystem(db, { cancelOpen: false, cancelOrders: async () => void calls++ });
  assert.equal(calls, 0);
  assert.equal(isHalted(db), true);
  assert.equal(cancelsOrders(db), false);
});

test("a failed cancellation leaves the halt on and says so", async () => {
  const { db } = open();
  await haltSystem(db, { cancelOrders: async () => { throw new Error("broker down"); } });
  assert.equal(isHalted(db), true);
  assert.equal(cancelsOrders(db), true);
  const failed = listInbox(db).find((row) => row.kind === "cancel_failed");
  assert.equal(failed?.text, "The halt is on, but cancelling the open orders failed: broker down.");
});

test("the halt survives a restart", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ai-fund-halt-")), "office.db");
  const first = open(path).db;
  await haltSystem(first);
  first.close();
  const second = open(path).db;
  assert.equal(isHalted(second), true);
  assert.equal(cancelsOrders(second), true);
  second.close();
});
