import assert from "node:assert/strict";
import { test } from "node:test";
import { dec } from "../../src/decimal.ts";
import { createEventLog } from "../../src/runtime/events.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";

const event = { type: "order.created", subject: "order:1", payload: { price: dec("10.5") }, actor: "test" };

test("listeners hear an event only after its transaction is saved", () => {
  const db = openOfficeDb(":memory:");
  const events = createEventLog(db);
  const heard: string[] = [];
  const stop = events.listen((item) => heard.push(item.type));
  db.transaction(() => {
    events.append(event);
    assert.deepEqual(heard, []);
  });
  assert.deepEqual(heard, ["order.created"]);
  assert.throws(() => db.transaction(() => {
    events.append(event);
    throw new Error("undo");
  }), /undo/);
  assert.equal(heard.length, 1);
  stop();
  events.append(event);
  assert.equal(heard.length, 1);
  db.close();
});

test("a failing listener stops neither the others nor the writer", () => {
  const db = openOfficeDb(":memory:");
  const events = createEventLog(db);
  let heard = 0;
  events.listen(() => {
    throw new Error("broken");
  });
  events.listen(() => heard++);
  events.append(event);
  assert.equal(heard, 1);
  db.close();
});

test("the log is read from a given event on, with payloads as stored", () => {
  const db = openOfficeDb(":memory:");
  const events = createEventLog(db);
  const first = events.append({ ...event, commandId: "c-1" });
  events.append({ ...event, payload: ["a"] });
  events.append({ ...event, payload: null });
  assert.deepEqual(first.payload, { price: "10.5" });
  assert.deepEqual(events.since(0)[0], first);
  assert.deepEqual(events.since(first.id).map((item) => item.payload), [{ data: ["a"] }, { data: null }]);
  assert.equal(events.since(0, 2).length, 2);
  db.close();
});
