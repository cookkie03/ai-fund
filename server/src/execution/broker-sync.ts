/** Applying broker order updates and reconciling local orders and trades with the broker. */
import type { Order, TradeUpdate } from "../brokers/types.ts";
import { dec, type Decimal } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import {
  getOrder, getOrderByClientId, insertOrderEvent, updateOrderStatus, type ExitReason, type OrderRow, type TradeRow,
} from "../storage/office/orders.ts";
import { cancelBuysPastCheck, cancelWorkingOrders, recordUnfilledEnd } from "./order-cancellation.ts";
import { BROKER_STATUS_MAP, moveOrder, nowText, type OrderFlow } from "./order-types.ts";
import {
  closeTradesWithoutPosition, reportMissingStops, sharesWithoutStop, stopCheckIsDue,
} from "./position-stops.ts";
import { finishSellsOfClosedTrades } from "./sell-submission.ts";
import { cancelsOrders } from "./system-halt.ts";
import { recordExitFill, recordPartialExit } from "./trade-exits.ts";
import { getOpenTrade, recordEntryFill } from "./trade-manager.ts";

const log = logger("execution.broker-sync");

/** A decimal that is there and not zero, else `null`. */
const nonZero = (value: Decimal | null | undefined): Decimal | null => (value && !value.isZero() ? value : null);

/**
 * Applies an update of the broker's stream: the order status and its event, the trade a filled entry opens and
 * the one a filled exit closes, all saved together or not at all: an order must never be filled without its trade.
 * Idempotent on (order, event, timestamp). The caller holds the lock.
 */
export function applyBrokerUpdate(flow: OrderFlow, update: TradeUpdate): void {
  flow.db.transaction(() => applyInTransaction(flow, update));
}

/** Records in the database what a broker trade update means for the order and its trade. */
function applyInTransaction(flow: OrderFlow, update: TradeUpdate): void {
  const { db } = flow;
  const event = update.event.toLowerCase().trim();
  const order = update.order;
  const brokerOrderId = order.id ?? "";
  const symbol = (order.symbol ?? "").toUpperCase();
  const side = (order.side ?? "").toLowerCase();
  const orderType = (order.order_type ?? "").toLowerCase();
  const ts = update.timestamp ?? nowText(flow);
  // A fill event describes only the last piece; the order carries its average price and total.
  const filled = event === "fill";
  const price = (filled ? nonZero(order.average_fill_price) : null) ??
    update.price ?? nonZero(order.average_fill_price) ?? order.limit_price ?? null;
  const qty = (filled ? nonZero(order.filled_quantity) : null) ??
    update.qty ?? nonZero(order.filled_quantity) ?? order.quantity ?? null;

  const local = (order.client_order_id ? getOrderByClientId(db, order.client_order_id) : null) ??
    (brokerOrderId
      ? db.get<OrderRow>("SELECT * FROM orders WHERE broker_order_id = ?", brokerOrderId) ?? null
      : null);

  if (local) {
    if (db.get("SELECT 1 FROM order_events WHERE order_id = ? AND event = ? AND ts = ?", local.id, event, ts)) return;
    recordOrderUpdate(flow, local, { event, brokerOrderId, order, price, qty, ts });
    if (filled && (side === "buy" || local.side === "buy")) {
      if (!db.get("SELECT 1 FROM trades WHERE entry_order_id = ?", local.id)) {
        recordEntryFill(flow.trades, {
          orderId: local.id, fillPrice: price ?? 0, qty: qty ?? 0, ts, ticker: symbol || local.ticker,
        });
      }
      return;
    }
  }

  const exitReason = update.exit_reason ?? null;
  if (!filled || !(side === "sell" || exitReason !== null)) return;
  const localSell = local?.side === "sell";
  // A manual close already recorded when it was sent.
  if (localSell && db.get("SELECT 1 FROM order_events WHERE order_id = ? AND event = 'exit_recorded'", local!.id)) return;
  const ticker = symbol || local?.ticker || "";
  const trade = ticker ? getOpenTrade(db, ticker) : null;
  if (!trade) return;
  const events: { ts?: string }[] = trade.events_json ? JSON.parse(trade.events_json) : [];
  if (events.some((known) => known.ts === ts)) return;

  if (localSell && qty !== null) {
    const remaining = trade.qty - (trade.closed_qty || 0);
    if (qty.gt(0) && qty.toNumber() < remaining - 1e-9) {
      recordPartialExit(flow.trades, trade.id, qty, price ?? 0, ts);
      return;
    }
  }
  recordExitFill(flow.trades, {
    tradeId: trade.id,
    exitPrice: price ?? 0,
    exitReason: localSell ? "pm_sell" : exitReasonOf(exitReason, orderType, price, trade),
    ts,
  });
}

/** Why a trade closed: the explicit reason if known, otherwise guessed from the order type and price. */
function exitReasonOf(explicit: string | null, orderType: string, price: Decimal | null, trade: TradeRow): ExitReason {
  if (explicit === "tp" || explicit === "sl" || explicit === "pm_sell" || explicit === "expired") return explicit;
  if (orderType === "stop" || orderType === "stop_limit") return "sl";
  if (orderType !== "limit" && price !== null && price.lte(trade.entry_price)) return "sl";
  return "tp";
}

/** Saves the new status of a local order, what an early end had filled, and the event of the update. */
function recordOrderUpdate(flow: OrderFlow, local: OrderRow, update: {
  event: string;
  brokerOrderId: string;
  order: Partial<Order>;
  price: Decimal | null;
  qty: Decimal | null;
  ts: string;
}): void {
  const { db } = flow;
  const { event, brokerOrderId, order, ts } = update;
  let status = BROKER_STATUS_MAP[event] ?? BROKER_STATUS_MAP[(order.status ?? "").toLowerCase()] ?? local.status;
  // A late "accepted" or "new" event must not reopen an order that is already finished.
  if (status === "submitted" && ["filled", "cancelled", "superseded", "expired"].includes(local.status)) {
    status = local.status;
  }
  const price = update.price?.toNumber() ?? null;
  const qty = update.qty?.toNumber() ?? null;
  db.transaction(() => {
    if (status !== local.status && moveOrder(db, local.id, local.status, status)) {
      if (status === "cancelled" || status === "expired") {
        recordUnfilledEnd(flow, local, order.filled_quantity ?? dec(0), order.average_fill_price ?? null, ts);
      }
    }
    insertOrderEvent(db, {
      orderId: local.id, event, detail: { broker_order_id: brokerOrderId, broker_event: event, price, qty }, ts,
    });
    db.eventLog?.append({
      type: "order.status_changed",
      subject: `order:${local.id}`,
      payload: { order_id: local.id, status, broker_order_id: brokerOrderId, event, price, qty, ts },
      actor: "broker_stream",
    });
  });
}

const OPEN_STATUSES = ["submitted", "submitting"];

/**
 * Aligns the local orders still marked as sent with the broker; returns the ids of those whose status changed.
 * While halted, it first cancels the orders still working. The caller holds the lock.
 */
export async function syncOrderStatuses(flow: OrderFlow): Promise<number[]> {
  const { db, broker } = flow;
  if (cancelsOrders(db)) await cancelWorkingOrders(flow);

  const rows = db.all<OrderRow>(
    "SELECT * FROM orders WHERE status IN ('submitted', 'submitting') " +
      // A PM sell carrying the id of the entry bracket: the status of that order is not the sell's.
      "AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = orders.id " +
      "AND e.event = 'tp_modified_for_sell' " +
      "AND json_extract(e.detail_json, '$.target_broker_order_id') = orders.broker_order_id)",
  );
  const changed: number[] = [];
  for (const { id, broker_order_id: knownId, client_order_id: clientOrderId } of rows) {
    let atBroker: Order | null;
    try {
      atBroker = knownId ? await broker.getOrder(knownId) : await broker.findByClientId(clientOrderId);
    } catch (error) {
      log.warning(`Order sync failed for ${clientOrderId}: ${errorText(error)}`);
      continue;
    }
    if (!atBroker) continue;
    const row = getOrder(db, id)!; // read again after the broker call
    if (!OPEN_STATUSES.includes(row.status)) continue;
    const brokerOrderId = row.broker_order_id || atBroker.id;
    if (!row.broker_order_id) moveOrder(db, id, row.status, row.status, brokerOrderId);
    const order = atBroker;
    try {
      if (db.transaction(() => applyBrokerState(flow, { ...row, broker_order_id: brokerOrderId }, order))) {
        changed.push(id);
      }
    } catch (error) {
      // Nothing of it was saved: the next sync tries again, and the other orders go on.
      log.error(`Broker state of ${clientOrderId} not saved`, error);
    }
  }
  return changed;
}

/** Records what the broker says of an order as if the stream had sent it; true when its status changed. */
function applyBrokerState(flow: OrderFlow, row: OrderRow, atBroker: Order): boolean {
  const { db } = flow;
  const raw = atBroker.status.toLowerCase();
  if (raw === "replaced" && row.side === "sell") {
    // The take profit was moved again, by the user or at the broker: this sell is over.
    db.transaction(() => {
      updateOrderStatus(db, { orderId: row.id, status: "superseded" });
      insertOrderEvent(db, { orderId: row.id, event: "superseded", detail: { reason: "Take profit moved again" } });
    });
    return true;
  }
  const status = BROKER_STATUS_MAP[raw];
  if (status === undefined) return false;
  const isFill = raw === "fill" || raw === "filled";
  const changed = status !== row.status;
  if (!isFill && !changed) return false;

  const price = nonZero(atBroker.average_fill_price) ?? atBroker.limit_price;
  const qty = nonZero(atBroker.filled_quantity) ?? atBroker.quantity;
  insertOrderEvent(db, {
    orderId: row.id, event: "reconciled", detail: { broker_order_id: row.broker_order_id, broker_status: raw },
  });
  const order: Partial<Order> = {
    id: row.broker_order_id!, client_order_id: row.client_order_id, symbol: row.ticker, side: row.side,
  };
  applyBrokerUpdate(flow, {
    event: isFill ? "fill" : status,
    price: price ?? dec(0),
    qty: qty ?? dec(0),
    timestamp: atBroker.filled_at || atBroker.updated_at || nowText(flow),
    order: isFill
      ? { ...order, status: "filled", order_type: "limit" }
      : { ...order, status, filled_quantity: atBroker.filled_quantity, average_fill_price: price },
  });
  return changed;
}

/** Tickers with a position at the broker; `null` when the positions cannot be read. */
async function heldTickers(flow: OrderFlow): Promise<Set<string> | null> {
  try {
    const positions = await flow.broker.getPositions();
    return new Set(positions.filter((p) => p.qty > 0).map((p) => p.symbol.toUpperCase()));
  } catch (error) {
    log.warning(`Error reading broker positions during sync: ${errorText(error)}`);
    return null;
  }
}

/** Aligns local orders and open trades with the broker; returns the ids of the orders that changed. */
export async function syncBrokerOrders(flow: OrderFlow): Promise<number[]> {
  await cancelBuysPastCheck(flow, nowText(flow));
  const changed = await syncOrderStatuses(flow);
  finishSellsOfClosedTrades(flow);
  // The stops first: one that fills in between belongs to a position that is already gone below.
  const missing = stopCheckIsDue(flow) ? await sharesWithoutStop(flow) : new Map<number, Decimal>();
  const held = await heldTickers(flow);
  if (held) {
    await closeTradesWithoutPosition(flow, held);
    reportMissingStops(flow, missing, held);
  }
  return changed;
}

/** Cancels every working order at once, then looks for positions left without a stop. The caller holds the lock. */
export async function cancelOrdersAtHalt(flow: OrderFlow): Promise<void> {
  await syncOrderStatuses(flow);
  const missing = await sharesWithoutStop(flow);
  reportMissingStops(flow, missing, (await heldTickers(flow)) ?? new Set());
}

/** Ends the buys past their check before the PM looks at the ticker again. The caller holds the lock. */
export async function cancelUnfilledBuys(flow: OrderFlow, now: string): Promise<void> {
  await cancelBuysPastCheck(flow, now);
  await syncOrderStatuses(flow);
}
