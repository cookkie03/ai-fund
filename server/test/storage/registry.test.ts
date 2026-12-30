import assert from "node:assert/strict";
import { test } from "node:test";
import { openOfficeDb } from "../../src/storage/office-db.ts";
import { RegistryWriter } from "../../src/storage/registry.ts";

/** A test record of a model call. */
const call = (agent: string) => ({ agent, model: "m", tokensIn: 1, tokensOut: 1, cost: 0, durationMs: 1 });
/** The agents of the saved model calls, in order. */
const agents = (db: ReturnType<typeof openOfficeDb>) =>
  db.all<{ agent: string }>("SELECT agent FROM llm_calls ORDER BY id").map((row) => row.agent);

test("records are written when the batch is full, never inside the caller's transaction", async () => {
  const db = openOfficeDb(":memory:");
  const writer = new RegistryWriter(db, { batchSize: 2, flushInterval: 60 });
  db.transaction(() => {
    writer.enqueue(call("a"));
    writer.enqueue(call("b"));
    assert.deepEqual(agents(db), []);
  });
  await Promise.resolve();
  assert.deepEqual(agents(db), ["a", "b"]);
  writer.enqueue(call("c"));
  writer.close();
  assert.deepEqual(agents(db), ["a", "b", "c"]);
});

test("the timer flushes what is queued", async () => {
  const db = openOfficeDb(":memory:");
  const writer = new RegistryWriter(db, { flushInterval: 0.01 });
  writer.enqueue(call("a"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(agents(db), ["a"]);
  writer.close();
});

test("a full queue drops the oldest records and counts them", () => {
  const db = openOfficeDb(":memory:");
  const writer = new RegistryWriter(db, { batchSize: 10, flushInterval: 60, maxQueueSize: 3 });
  for (let i = 0; i < 6; i++) writer.enqueue(call(`a${i}`));
  assert.equal(writer.droppedCount, 3);
  writer.close();
  assert.deepEqual(agents(db), ["a3", "a4", "a5"]);
});

test("a failed flush keeps the records", (t) => {
  t.mock.method(process.stderr, "write", () => true);
  const db = openOfficeDb(":memory:");
  const writer = new RegistryWriter(db, { flushInterval: 60 });
  writer.enqueue(call("a"));
  db.exec("ALTER TABLE llm_calls RENAME TO away");
  writer.flush();
  db.exec("ALTER TABLE away RENAME TO llm_calls");
  writer.close();
  assert.deepEqual(agents(db), ["a"]);
});
