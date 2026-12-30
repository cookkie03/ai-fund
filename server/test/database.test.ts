import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseIso, toIso } from "../src/clock.ts";
import { dec } from "../src/decimal.ts";
import { Mutex } from "../src/mutex.ts";
import { Database, lockDatabase } from "../src/storage/database.ts";

/** The path of a database in a new temporary folder. */
const file = () => join(mkdtempSync(join(tmpdir(), "ai-fund-")), "office.db");

test("a failed transaction saves nothing and drops its callbacks", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (x)");
  let called = 0;
  assert.throws(() => db.transaction(() => {
    db.run("INSERT INTO t VALUES (?)", 1);
    db.transaction(() => db.afterCommit(() => { called += 1; }));
    throw new Error("stop");
  }), /stop/);
  assert.deepEqual(db.all("SELECT * FROM t"), []);
  db.transaction(() => db.run("INSERT INTO t VALUES (?)", true));
  assert.deepEqual(db.all("SELECT * FROM t"), [{ x: 1 }]);
  assert.equal(called, 0);
});

test("async work is refused inside a transaction", () => {
  const db = new Database(":memory:");
  assert.throws(() => db.transaction(async () => 1), /cannot wait/);
  db.transaction(() => undefined); // the connection is still usable
});

test("a second writer is refused until the first releases the lock", () => {
  const path = file();
  const release = lockDatabase(path);
  assert.throws(() => lockDatabase(path), /already running/);
  release();
  lockDatabase(path)();
});

test("the database file is readable by its owner only", () => {
  const path = file();
  new Database(path).close();
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("the mutex keeps the order and survives an error", async () => {
  const mutex = new Mutex();
  const seen: number[] = [];
  const slow = mutex.run(async () => { await new Promise((r) => setTimeout(r, 5)); seen.push(1); });
  const broken = mutex.run(() => { throw new Error("no"); });
  await mutex.run(() => { seen.push(2); });
  await slow;
  await assert.rejects(broken, /no/);
  assert.deepEqual(seen, [1, 2]);
});

test("timestamps and decimals refuse what they cannot read", () => {
  assert.equal(toIso(new Date("2026-12-30T10:00:00Z")), "2026-12-30T10:00:00Z");
  assert.equal(toIso(new Date("2026-12-30T10:00:00.120Z")), "2026-12-30T10:00:00.120000Z");
  assert.throws(() => parseIso("2026-12-30T10:00:00"), /without time zone/);
  assert.throws(() => dec("NaN"));
  assert.equal(dec("0.1").plus("0.2").toString(), "0.3");
});
