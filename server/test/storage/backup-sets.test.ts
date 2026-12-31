import assert from "node:assert/strict";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { backUpAndThin, copiesToDelete, createSet, listSets } from "../../src/storage/backup-sets.ts";
import { getSecret, setSecret } from "../../src/storage/control-secrets.ts";
import { createAccount, listAccounts, openControlStore } from "../../src/storage/control.ts";
import { Database } from "../../src/storage/database.ts";

const NOW = new Date("2026-12-22T12:00:00Z");
const DAY = 86_400_000;
/** The date this many days ago. */
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
/** The folders of the listed backups. */
const paths = (folder: string) => listSets(folder).map((set) => set.path);

/** Two accounts: one with a database and a saved key, one never started. */
function installation() {
  const root = mkdtempSync(join(tmpdir(), "ai-fund-"));
  const data = join(root, "live");
  const main = join(data, "accounts", "one", "office.db");
  const store = openControlStore(data);
  const first = createAccount(store, "Main", "alpaca", null, main);
  createAccount(store, "Never started", "alpaca", null, join(data, "accounts", "two", "office.db"));
  setSecret(store, first.id, "broker", "api_key", "KEY-123");
  store.db.close();
  mkdirSync(dirname(main), { recursive: true });
  const db = new Database(main);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x TEXT)");
  for (let i = 0; i < 500; i++) db.run("INSERT INTO t VALUES (?)", `row ${i} ${"x".repeat(200)}`);
  db.close();
  return { data, main, copies: join(root, "copies") };
}

test("a set restores accounts, keys and databases together", () => {
  const { data, main, copies } = installation();
  const running = new Database(main); // the engine keeps writing while the copy is taken
  running.run("INSERT INTO t VALUES (?)", "before");
  const copy = createSet(data, copies, NOW);
  running.run("INSERT INTO t VALUES (?)", "later");
  running.close();

  rmSync(data, { recursive: true });
  const manifest: Record<string, string> = JSON.parse(readFileSync(join(copy, "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest).sort(), ["acc_1.db", "control.db", "master.key"]);
  for (const [name, original] of Object.entries(manifest)) {
    mkdirSync(dirname(original), { recursive: true });
    copyFileSync(join(copy, name), original);
  }
  const store = openControlStore(data);
  const account = listAccounts(store).find((item) => item.name === "Main")!;
  assert.equal(getSecret(store, account.id, "broker", "api_key"), "KEY-123");
  store.db.close();
  const db = new Database(main);
  assert.equal(db.get("SELECT count(*) AS n FROM t")?.n, 501);
  db.close();
});

test("only the owner can read a set", () => {
  const { data, copies } = installation();
  const copy = createSet(data, copies, NOW);
  assert.equal(copy, join(copies, "auto_20261222T120000Z"));
  assert.equal(statSync(copies).mode & 0o777, 0o700);
  assert.equal(statSync(copy).mode & 0o777, 0o700);
  assert.deepEqual(new Set(readdirSync(copy).map((file) => statSync(join(copy, file)).mode & 0o777)), new Set([0o600]));
});

test("a year of copies gets thinner with age", () => {
  let copies: Date[] = [];
  let now = NOW;
  for (let i = 0; i < 500 * 4; i++) {
    now = new Date(now.getTime() + DAY / 4);
    copies.push(now);
    const doomed = new Set(copiesToDelete(copies, now));
    copies = copies.filter((copy) => !doomed.has(copy));
  }
  const ages = copies.map((copy) => (now.getTime() - copy.getTime()) / DAY);
  /** How many backups have an age in this range. */
  const count = (newer: number, older: number) => ages.filter((age) => age > newer && age <= older).length;
  assert.equal(ages.at(-1), 0);
  assert.equal(ages.filter((age) => age < 2).length, 8);
  assert.ok(count(2, 14) >= 11 && count(2, 14) <= 13); // one a day
  assert.ok(count(14, 60) >= 6 && count(14, 60) <= 8); // one a week
  assert.ok(count(60, 365) >= 9 && count(60, 365) <= 12); // one a month
  assert.ok(Math.max(...ages) <= 365);
});

test("the newest copy survives even when everything is old", () => {
  const old = [daysAgo(900), daysAgo(800)];
  assert.deepEqual(copiesToDelete(old, NOW), [old[0]]);
  assert.deepEqual(copiesToDelete([], NOW), []);
});

test("thinning never touches what it did not create", () => {
  const { data, copies } = installation();
  const old = createSet(data, copies, daysAgo(900));
  const byHand = [join(copies, "backup_20200101_000000_000000.db"), `${old} my copy`];
  writeFileSync(byHand[0]!, "mine");
  cpSync(old, byHand[1]!, { recursive: true });
  const { path, deleted } = backUpAndThin(data, copies, NOW);
  assert.deepEqual(deleted, [old.slice(copies.length + 1)]);
  assert.ok(existsSync(path));
  assert.ok(!existsSync(old));
  assert.ok(byHand.every((item) => existsSync(item)));
});

test("a bad copy is refused and the old ones stay", () => {
  const problems: Record<string, [(main: string, data: string) => void, RegExp]> = {
    "damaged database": [(main) => {
      const content = readFileSync(main);
      content.fill(0xab, 4096 * 3, 4096 * 20);
      writeFileSync(main, content);
    }, /malformed|damaged/],
    "changed key": [(_, data) => writeFileSync(join(data, "master.key"), Buffer.alloc(32, 1).toString("base64url")), /does not open/],
    "lost key": [(_, data) => unlinkSync(join(data, "master.key")), /does not open/],
    "lost database": [(main) => unlinkSync(main), /is missing/],
    "lost control.db": [(_, data) => unlinkSync(join(data, "control.db")), /control\.db is missing/],
  };
  for (const [name, [damage, message]] of Object.entries(problems)) {
    const { data, main, copies } = installation();
    const good = createSet(data, copies, daysAgo(900));
    damage(main, data);
    assert.throws(() => backUpAndThin(data, copies, NOW), message, name);
    assert.deepEqual(paths(copies), [good], name);
  }
});

test("a full disk is refused before anything is written", () => {
  const { data, copies } = installation();
  assert.throws(() => createSet(data, copies, NOW, () => 10), /Not enough free space/);
  assert.deepEqual(readdirSync(copies), []);
});

test("leftovers of a killed copy are not a set and get removed", () => {
  const { data, copies } = installation();
  const leftover = join(copies, "auto_20261220T000000Z.partial");
  mkdirSync(leftover, { recursive: true });
  assert.deepEqual(listSets(copies), []);
  backUpAndThin(data, copies, NOW);
  assert.ok(!existsSync(leftover));
});
