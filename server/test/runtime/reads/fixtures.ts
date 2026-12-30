/** A running account on an empty in-memory database, and short ways to put rows in it. */
import { officeSettingsSchema } from "../../../src/config/office-settings.ts";
import { ensureSchema } from "../../../src/data/cache-writes.ts";
import type { AccountRuntime } from "../../../src/runtime/types.ts";
import { openOfficeDb, type OfficeDb } from "../../../src/storage/office-db.ts";
import { FakeBroker } from "../../brokers/fake-broker.ts";
import { fakeMarketData } from "../../tools/fakes.ts";

export const NOW = new Date("2026-06-10T15:00:00Z"); // a Wednesday, 11:00 in New York

/** Inserts one row and returns its id. */
export function insert(db: OfficeDb, table: string, row: Record<string, string | number | null>): number {
  const columns = Object.keys(row);
  const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
  return db.run(sql, ...Object.values(row)).id;
}

/** A runtime whose clock stands at `NOW`; `fields` replaces any part of it. */
export function testRuntime(fields: Partial<AccountRuntime> = {}): AccountRuntime {
  const runtime = {
    db: openOfficeDb(":memory:"),
    clock: () => NOW,
    env: {},
    settingsAtStart: officeSettingsSchema.parse({}),
    broker: new FakeBroker(),
    marketData: fakeMarketData(),
    accountLabel: "Test account",
    ensureBriefingSummary: async () => {},
    status: () => ({ brokerConfigured: true, streamConnected: false, streamError: null, nextRuns: {} }),
    ...fields,
  };
  ensureSchema(runtime.db); // a running account has done it: its data cache does at the start
  return runtime as unknown as AccountRuntime; // the reads never use the event log or the commands
}

/** An entry order and its open trade: 10 AAPL at 100 with stop 90 and target 130. */
export function openTrade(db: OfficeDb, fields: Record<string, string | number | null> = {}): number {
  const order = insert(db, "orders", {
    ticker: "AAPL", side: "buy", draft_json: '{"quantity":"10","entry":"100","stop":"90","take_profit":"130"}',
    draft_hash: `hash-${Math.random()}`, approval_status: "auto", client_order_id: `c-${Math.random()}`,
    status: "filled", created_ts: "2026-06-01T14:00:00Z",
  });
  return insert(db, "trades", {
    ticker: "AAPL", entry_order_id: order, opened_ts: "2026-06-01T14:00:00Z", entry_price: 100, qty: 10,
    initial_stop: 90, proposed_by: "ticker:AAPL", ...fields,
  });
}

/** A portfolio snapshot; by default 10 AAPL at 120 and 8800 of cash. */
export function snapshot(db: OfficeDb, ts = "2026-06-10T14:59:00Z", equity = 10_000, positions?: object[]): void {
  insert(db, "portfolio_snapshots", {
    ts,
    equity,
    cash: 8800,
    positions_json: JSON.stringify(positions ?? [{ symbol: "AAPL", qty: 10, current_price: 120, market_value: 1200 }]),
  });
}
