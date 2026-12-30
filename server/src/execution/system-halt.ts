/** The persisted trading halt. While it is on, no new order is sent; the flag survives a restart. */
import { systemClock, toIso } from "../clock.ts";
import { errorText, logger } from "../log.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { addInbox } from "../storage/office/versions.ts";

const log = logger("execution.system-halt");

/** Cancels the working orders at the broker and records the outcome; the order flow provides it. */
export type CancelOrders = () => Promise<void>;

/** The saved value and time of a system state key, or undefined. */
function read(db: OfficeDb, key: string): { value: string; updated_ts: string } | undefined {
  createTable(db);
  return db.get("SELECT value, updated_ts FROM system_state WHERE key = ?", key);
}

/** Creates the system state table if it does not exist. */
function createTable(db: OfficeDb): void {
  db.exec("CREATE TABLE IF NOT EXISTS system_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL)");
}

/** Saves a system state value, replacing the old one. */
function write(db: OfficeDb, key: string, value: string, ts: string): void {
  createTable(db);
  db.run(
    "INSERT INTO system_state (key, value, updated_ts) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
    key, value, ts,
  );
}

/** Whether trading is halted; read from the DB every time. */
export function isHalted(db: OfficeDb): boolean {
  return read(db, "halted")?.value === "1";
}

/** Whether the system is halted and the halt asked to cancel the open orders. */
export function cancelsOrders(db: OfficeDb): boolean {
  return isHalted(db) && read(db, "halt_cancel_open")?.value === "1";
}

/** When the halt flag last changed; empty when it never did. */
export function haltedSince(db: OfficeDb): string {
  return read(db, "halted")?.updated_ts ?? "";
}

/**
 * Stops trading, then cancels the open orders. The flag is saved before the first `await`, so call this without
 * waiting for the order lock (let `cancelOrders` take it). If cancelling fails halfway the halt stays on: the
 * orders already cancelled stay cancelled, the others keep working at the broker, the Inbox says so, and each
 * broker sync must try again while `cancelsOrders` is true.
 */
export async function haltSystem(
  db: OfficeDb,
  options: { cancelOpen?: boolean; cancelOrders?: CancelOrders } = {},
): Promise<void> {
  const { cancelOpen = true, cancelOrders } = options;
  const ts = toIso(systemClock());
  db.transaction(() => {
    write(db, "halted", "1", ts);
    write(db, "halt_cancel_open", cancelOpen ? "1" : "0", ts);
    addInbox(db, { kind: "halt", text: "System halted: trading stopped", ts });
    db.eventLog?.append({
      type: "halt.changed", subject: "halt", payload: { halted: true, cancel_open: cancelOpen }, actor: "system",
    });
  });
  if (!cancelOpen || !cancelOrders) return;
  try {
    await cancelOrders();
  } catch (error) {
    // The halt itself must hold whatever happens to the orders.
    log.error("Cancelling the orders at the halt failed", error);
    addInbox(db, {
      kind: "cancel_failed",
      text: `The halt is on, but cancelling the open orders failed: ${errorText(error)}.`,
    });
  }
}

/** Allows trading again. */
export function resumeSystem(db: OfficeDb): void {
  const ts = toIso(systemClock());
  db.transaction(() => {
    write(db, "halted", "0", ts);
    addInbox(db, { kind: "resume", text: "System resumed: trading allowed", ts });
    db.eventLog?.append({ type: "halt.changed", subject: "halt", payload: { halted: false }, actor: "system" });
  });
}
