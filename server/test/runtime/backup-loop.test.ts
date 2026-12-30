import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createBackupLoop, RETRY_AFTER_MS } from "../../src/runtime/backup-loop.ts";
import { createDbBackup } from "../../src/storage/backup.ts";
import { listSets } from "../../src/storage/backup-sets.ts";
import { accountDbPath, createAccount, openControlStore } from "../../src/storage/control.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";
import { insertBackupRecord, listBackupRecords, listInbox } from "../../src/storage/office/versions.ts";
import { tempDir } from "../api/fixtures.ts";

const NOW = new Date("2026-12-22T12:00:00Z");
const HOUR = 3_600_000;
/** The time this many milliseconds after the start. */
const after = (ms: number) => new Date(NOW.getTime() + ms);

/** Builds the data folder, accounts and backup folder for a test. */
function setup() {
  const data = join(tempDir(), "live");
  const store = openControlStore(data);
  const account = createAccount(store, "Main", "alpaca", null, accountDbPath("acc_1", data));
  const db = openOfficeDb(account.db_path);
  const folder = join(tempDir(), "copies");
  /** A new backup loop. */
  const make = () => createBackupLoop(data, folder, () => [db]);
  return { db, folder, make };
}

test("copies at once and then every six hours, also after a restart", () => {
  const { folder, make } = setup();
  assert.equal(make().runOnce(NOW), 6 * HOUR);
  const restarted = make();
  assert.equal(restarted.runOnce(after(HOUR)), 5 * HOUR);
  assert.equal(listSets(folder).length, 1);
  restarted.runOnce(after(6 * HOUR));
  assert.equal(listSets(folder).length, 2);
});

test("the backup list matches the copies that exist", () => {
  const { db, folder, make } = setup();
  make().runOnce(after(-900 * 24 * HOUR));
  const byHand = createDbBackup(db);
  insertBackupRecord(db, { name: byHand.name, sizeBytes: byHand.size_bytes });
  make().runOnce(NOW);
  const sets = listSets(folder);
  assert.equal(sets.length, 1);
  const names = listBackupRecords(db).map((record) => record.name).sort();
  assert.deepEqual(names, [basename(sets[0]!.path), byHand.name].sort());
});

test("a failed copy reaches the inbox once and is retried", () => {
  const { db, folder, make } = setup();
  writeFileSync(folder, "a file where the folder should be");
  const loop = make();
  assert.equal(loop.runOnce(NOW), RETRY_AFTER_MS);
  assert.equal(loop.runOnce(after(RETRY_AFTER_MS)), RETRY_AFTER_MS);
  const messages = listInbox(db, true).filter((message) => message.kind === "backup_error");
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /Automatic backup failed/);
  rmSync(folder);
  assert.equal(loop.runOnce(after(2 * RETRY_AFTER_MS)), 6 * HOUR);
});

test("the timer copies once started, twice started is one, and stops", async () => {
  const { folder, make } = setup();
  const loop = make();
  loop.start();
  loop.start();
  try {
    for (let i = 0; i < 100 && listSets(folder).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  } finally {
    loop.stop();
  }
  assert.equal(listSets(folder).length, 1);
  assert.ok(!loop.isRunning());
});
