/** Orders that end before they are filled: the cancels of a halt or of a check, and the part that was filled. */
import { dec, type Decimal } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import { getOrder, insertOrderEvent, updateOrderStatus, type OrderRow } from "../storage/office/orders.ts";
import { addInbox } from "../storage/office/versions.ts";
import { moveOrder, type OrderFlow } from "./order-types.ts";
import { isLiveTakeProfit, recordTarget, takeProfitMove, type TakeProfitMove } from "./sell-submission.ts";
import { haltedSince } from "./system-halt.ts";
import { recordExitFill, recordPartialExit } from "./trade-exits.ts";
import { getOpenTrade, recordEntryFill } from "./trade-manager.ts";

const log = logger("execution.order-cancellation");

const NOTHING_TO_CANCEL = [
  "fill", "filled", "canceled", "cancelled", "expired", "rejected", "replaced", "pending_cancel",
];
const WORKING = ["submitted", "submitting", "queued"];

/**
 * Asks the broker to cancel every working order; the broker sync then records what it confirms. Runs at the
 * halt and at each sync while halted, so an order not cancelled, or that arrived late, is tried again.
 * The caller holds the lock.
 */
export async function cancelWorkingOrders(flow: OrderFlow): Promise<void> {
  const rows = flow.db.all<OrderRow>(
    "SELECT * FROM orders WHERE status IN ('submitted', 'submitting', 'queued') ORDER BY id",
  );
  for (const row of rows) await tryToCancel(flow, row.id, "System halt", haltedSince(flow.db));
}

/**
 * Cancels the unfilled buys whose ticker has reached its scheduled check: the PM decides again. Runs at each
 * broker sync, so a cancel the broker has not confirmed is tried again. The caller holds the lock.
 */
export async function cancelBuysPastCheck(flow: OrderFlow, now: string): Promise<void> {
  const rows = flow.db.all<OrderRow & { check_ts: string }>(
    "SELECT o.*, MIN(t.when_ts) AS check_ts FROM orders o " +
      "JOIN scheduled_tasks t ON UPPER(t.chat) = o.ticker " +
      "WHERE o.side = 'buy' AND o.status IN ('submitted', 'submitting') " +
      "AND t.source = 'agent' AND t.status != 'cancelled' " +
      "AND julianday(t.when_ts) > julianday(o.created_ts) AND julianday(t.when_ts) <= julianday(?) " +
      "GROUP BY o.id ORDER BY o.id",
    now,
  );
  for (const row of rows) await tryToCancel(flow, row.id, "Scheduled check reached", row.check_ts);
}

/** Cancels one order; a failure is logged and reported so it can be tried again later. */
async function tryToCancel(flow: OrderFlow, orderId: number, reason: string, since: string): Promise<void> {
  const order = getOrder(flow.db, orderId)!; // read again: earlier cancels awaited the broker
  if (!WORKING.includes(order.status)) return;
  try {
    await cancelWorkingOrder(flow, order, reason, since);
  } catch (error) {
    // One order's failure must not stop the others.
    log.warning(`Order ${order.client_order_id} not cancelled (${reason}): ${errorText(error)}`);
    reportNotCancelled(flow, order, reason, since, `${errorText(error)}. Trying again at the next broker syncs`);
  }
}

/** Cancels an order that is still working, undoing what a sell had changed. */
async function cancelWorkingOrder(flow: OrderFlow, order: OrderRow, reason: string, since: string): Promise<void> {
  const { db, broker } = flow;
  const orderId = order.id;
  if (order.status === "queued") { // never sent to the broker
    db.transaction(() => {
      updateOrderStatus(db, { orderId, status: "cancelled" });
      insertOrderEvent(db, { orderId, event: "cancelled", detail: { reason } });
    });
    return;
  }
  const moved = takeProfitMove(flow, order);
  if (moved) return undoSell(flow, order, moved, reason, since);

  const brokerId = order.broker_order_id;
  const found = brokerId ? await broker.getOrder(brokerId) : await broker.findByClientId(order.client_order_id);
  if (!found) {
    reportNotCancelled(flow, order, reason, since, "not found at the broker. Looking again at the next broker syncs");
    return;
  }
  // A status we do not know counts as working: better a refused cancel than an order left alive.
  if (NOTHING_TO_CANCEL.includes(found.status.toLowerCase())) return;
  await broker.cancel(brokerId || found.id);
  insertOrderEvent(db, { orderId, event: "cancel_requested", detail: { reason } });
}

/** Puts back the target a PM sell had moved. Cancelling it would cancel the stop too. */
async function undoSell(
  flow: OrderFlow, sell: OrderRow, moved: TakeProfitMove, reason: string, since: string,
): Promise<void> {
  const { db, broker } = flow;
  const target = moved.original_target ?? null;
  if (target === null) {
    reportNotCancelled(
      flow, sell, reason, since,
      "it moved the target of the position and the previous target is unknown. Left at the broker",
    );
    return;
  }
  if (!(await isLiveTakeProfit(flow, sell))) return; // already over: the broker sync records how it ended
  const bracketId = moved.target_broker_order_id;
  await broker.moveTakeProfit(bracketId, dec(target));
  db.transaction(() => {
    recordTarget(flow, bracketId, target, [], "system_halt");
    moveOrder(db, sell.id, sell.status, "cancelled");
    insertOrderEvent(db, { orderId: sell.id, event: "cancelled", detail: { reason, restored_target: target } });
  });
}

/** Tells the user, once after `since`, that an order may still be working at the broker. */
function reportNotCancelled(flow: OrderFlow, order: OrderRow, reason: string, since: string, error: string): void {
  const { db } = flow;
  const told = db.get(
    "SELECT 1 FROM order_events WHERE order_id = ? AND event = 'cancel_failed' AND ts >= ?", order.id, since,
  );
  if (told) return;
  db.transaction(() => {
    insertOrderEvent(db, { orderId: order.id, event: "cancel_failed", detail: { reason, error } });
    addInbox(db, {
      kind: "cancel_failed",
      text: `${reason}, but the ${order.side} order ${order.client_order_id} on ${order.ticker} ` +
        `was not cancelled: ${error}.`,
    });
  });
}

/** Records the filled part of an order that ended early; the next check of the stops says if it has none. */
export function recordUnfilledEnd(
  flow: OrderFlow, order: OrderRow, filled: Decimal, price: Decimal | null, ts: string,
): void {
  const { db, trades } = flow;
  flow.stopsCheckedAt = null; // its shares may have lost their stop: check at this sync
  const { id: orderId, ticker } = order;
  if (order.side === "buy") {
    const known = db.get("SELECT 1 FROM trades WHERE entry_order_id = ?", orderId);
    if (filled.lte(0) || known) return;
    recordEntryFill(trades, { orderId, fillPrice: price!, qty: filled, ts, ticker });
    updateOrderStatus(db, { orderId, status: "cancelled" }); // recordEntryFill marks it filled
    return;
  }
  const trade = getOpenTrade(db, ticker);
  if (!trade) return;
  const remaining = dec(trade.qty).minus(dec(trade.closed_qty || 0));
  if (filled.gte(remaining)) {
    recordExitFill(trades, { tradeId: trade.id, exitPrice: price, exitReason: "pm_sell", ts });
  } else if (filled.gt(0)) {
    recordPartialExit(trades, trade.id, filled, price!, ts);
  }
}
