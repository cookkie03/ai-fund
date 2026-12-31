import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Database } from "../../src/storage/database.ts";
import { migrate, MIGRATIONS } from "../../src/storage/migrations.ts";
import { type OfficeDb, openOfficeDb } from "../../src/storage/office-db.ts";
import { addFilledTrade, listOrderEvents, newPath } from "./fixtures/office.ts";
import { openCycle } from "../../src/storage/office/cycles.ts";
import { insertOrderEvent } from "../../src/storage/office/orders.ts";
import { addWatchlist, listWatchlist } from "../../src/storage/office/tickers.ts";

const NOW = "2026-06-01T10:00:00Z";
const LAST = MIGRATIONS.at(-1)!.version;
const SCHEMA = "SELECT type,name,sql FROM sqlite_master ORDER BY name";
// Schema and migration list of a database created by the previous (Python) server.
const stored = JSON.parse(readFileSync(new URL("./fixtures/office-schema.json", import.meta.url), "utf8"));

/** The schema version of the database. */
const version = (db: Database) => db.get<{ v: number }>("SELECT MAX(version) AS v FROM schema_version")!.v;

/** Creates a database at an old schema version with data in it. */
function oldDatabase(path: string, upTo: number, fill: (db: Database) => void): void {
  const db = new Database(path);
  migrate(db, MIGRATIONS.slice(0, upTo));
  fill(db);
  db.close();
}

/** Asserts that the database is not damaged. */
function assertHealthy(db: Database): void {
  assert.deepEqual(db.all("PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
}

test("a new database has the stored schema, WAL, foreign keys and a bounded journal", () => {
  const db = openOfficeDb(newPath());
  assert.deepEqual(db.all(SCHEMA), stored.schema);
  assert.deepEqual(db.all("SELECT version,name FROM schema_version ORDER BY version"), stored.migrations);
  assert.deepEqual(db.get("PRAGMA journal_mode"), { journal_mode: "wal" });
  assert.deepEqual(db.get("PRAGMA foreign_keys"), { foreign_keys: 1 });
  assert.deepEqual(db.get("PRAGMA journal_size_limit"), { journal_size_limit: 67108864 });
  db.close();
});

test("an existing database is opened without applying or recording anything", () => {
  const path = newPath();
  const existing = new Database(path);
  const objects = stored.schema.filter((o: { sql: string | null; name: string }) => o.sql && o.name !== "sqlite_sequence");
  for (const type of ["table", "index"]) {
    for (const object of objects) if (object.type === type) existing.exec(object.sql);
  }
  for (const m of stored.migrations) existing.run("INSERT INTO schema_version VALUES (?, ?, ?)", m.version, m.name, NOW);
  const before = existing.all("SELECT * FROM schema_version");
  existing.close();
  const db = openOfficeDb(path);
  assert.deepEqual(db.all("SELECT * FROM schema_version"), before);
  db.close();
});

test("an upgrade from every old version keeps the data and matches a new database", () => {
  const fresh = openOfficeDb(newPath());
  /** The tables of the database with their columns. */
  const columns = (db: OfficeDb) =>
    db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(({ name }) => [
      name,
      db.all(`PRAGMA table_info(${name})`).map((c) => `${c.name} ${c.type} ${c.notnull} ${c.pk}`).sort(),
    ]);
  for (const old of MIGRATIONS.slice(0, -1)) {
    const path = newPath();
    let orderId = 0;
    oldDatabase(path, old.version, (db) => {
      assert.equal(version(db), old.version);
      orderId = addFilledTrade(db);
    });
    const db = openOfficeDb(path);
    assert.equal(version(db), LAST);
    assert.deepEqual(columns(db), columns(fresh));
    assert.deepEqual(db.all("SELECT ticker, entry_order_id, entry_price, qty FROM trades"), [
      { ticker: "AAPL", entry_order_id: orderId, entry_price: 150, qty: 10 },
    ]);
    assert.equal(listOrderEvents(db, orderId).length, 1);
    assertHealthy(db);
    db.close();
  }
  fresh.close();
});

test("an upgrade removes duplicate news and renames the old outcome", () => {
  const path = newPath();
  oldDatabase(path, 12, (db) => {
    for (const title of ["first", "again"]) {
      db.run(
        "INSERT INTO news (url, headline, source, published_at, fetched_at) VALUES ('https://x.test/1', ?, 't', ?, ?)",
        title, NOW, NOW,
      );
    }
    db.run("INSERT INTO cycles (ticker, status, opened_ts, outcome) VALUES ('AAPL', 'closed', ?, 'rimando')", NOW);
  });
  const db = openOfficeDb(path);
  assert.deepEqual(db.all("SELECT headline FROM news"), [{ headline: "first" }]);
  assert.deepEqual(db.all("SELECT outcome FROM cycles"), [{ outcome: "auto_deferred" }]);
  db.close();
});

test("an upgrade copies the PM reason only where the PM really decided", () => {
  const path = newPath();
  oldDatabase(path, 16, (db) => {
    for (const reason of ["PM: too risky", "Agent: trend"]) {
      db.run(
        "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, decided_ts, decided_by, " +
          "reason) VALUES ('AAPL', 'ticker:AAPL', 'deferred', 'buy', 0.5, ?, ?, 'portfolio_manager', ?)",
        NOW, NOW, reason,
      );
    }
    db.run(
      "INSERT INTO events (ts, type, actor, subject, payload) " +
        "VALUES (?, 'proposal.decided', 'portfolio_manager', 'proposal:1', '{}')",
      NOW,
    );
    addFilledTrade(db);
  });
  const db = openOfficeDb(path);
  assert.deepEqual(db.all("SELECT reason, decision_reason FROM proposals ORDER BY id"), [
    { reason: "PM: too risky", decision_reason: "PM: too risky" },
    { reason: "Agent: trend", decision_reason: null },
  ]);
  assert.deepEqual(db.all("SELECT proposal_id FROM orders"), [{ proposal_id: null }]);
  db.close();
});

test("a failed migration leaves the previous version untouched", () => {
  const db = openOfficeDb(newPath());
  const broken = { version: LAST + 1, name: "broken", sql: "CREATE TABLE half_done (id INTEGER); INSERT INTO missing VALUES (1);" };
  assert.throws(() => migrate(db, [...MIGRATIONS, broken]), /missing/);
  assert.equal(version(db), LAST);
  assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name = 'half_done'"), undefined);
  db.close();
});

test("foreign keys refuse orphans and cascade to order events", () => {
  const db = openOfficeDb(newPath());
  assert.throws(() => insertOrderEvent(db, { orderId: 999, event: "fill" }), /FOREIGN KEY/);
  const orderId = addFilledTrade(db);
  assert.throws(() => db.run("DELETE FROM orders WHERE id = ?", orderId), /FOREIGN KEY/);
  db.run("DELETE FROM trades");
  db.run("DELETE FROM orders WHERE id = ?", orderId);
  assert.deepEqual(listOrderEvents(db, orderId), []);
  db.close();
});

test("an error in a nested transaction saves nothing and publishes nothing", () => {
  const db = openOfficeDb(newPath());
  const published: string[] = [];
  assert.throws(() => db.transaction(() => {
    addWatchlist(db, { ticker: "AAPL" });
    db.afterCommit(() => published.push("AAPL"));
    db.transaction(() => {
      openCycle(db, { ticker: "MSFT" });
      throw new Error("stop halfway");
    });
  }), /stop halfway/);
  assert.deepEqual(listWatchlist(db), []);
  assert.deepEqual(published, []);
  addWatchlist(db, { ticker: "NVDA" });
  assert.deepEqual(listWatchlist(db).map((w) => w.ticker), ["NVDA"]);
  db.close();
});

test("a process killed inside a transaction loses only that transaction", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ai-fund-")), "office.db");
  const src = new URL("../../src/storage/", import.meta.url).href;
  const script = `
    const { openOfficeDb } = await import("${src}office-db.ts");
    const { addWatchlist } = await import("${src}office/tickers.ts");
    const db = openOfficeDb(${JSON.stringify(path)});
    addWatchlist(db, { ticker: "AAPL" });
    db.transaction(() => { addWatchlist(db, { ticker: "MSFT" }); process.exit(9); });
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 30_000 });
  assert.equal(result.status, 9, String(result.stderr));
  const db = openOfficeDb(path);
  assert.deepEqual(listWatchlist(db).map((w) => w.ticker), ["AAPL"]);
  assertHealthy(db);
  db.close();
});
