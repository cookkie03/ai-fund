/** Shared set-up of the storage tests. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "../../../src/storage/database.ts";

/** A path for a database that does not exist yet. */
export const newPath = () => join(mkdtempSync(join(tmpdir(), "ai-fund-")), "office.db");

/** An order with one event and its trade, using only the columns that exist since version 1. */
export function addFilledTrade(db: Database): number {
  const now = "2026-06-01T10:00:00Z";
  const orderId = db.run(
    "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, created_ts) " +
      "VALUES ('AAPL', 'buy', '{}', 'h', 'auto', 'cid-1', 'filled', ?)",
    now,
  ).id;
  db.run("INSERT INTO order_events (order_id, ts, event, detail_json) VALUES (?, ?, 'fill', '{}')", orderId, now);
  db.run(
    "INSERT INTO trades (ticker, entry_order_id, opened_ts, entry_price, qty) VALUES ('AAPL', ?, ?, 150.0, 10.0)",
    orderId, now,
  );
  return orderId;
}

/** The events of an order. */
export const listOrderEvents = (db: Database, orderId: number) =>
  db.all("SELECT * FROM order_events WHERE order_id = ?", orderId);
