/**
 * Portfolio Manager sells. The whole position: the take profit of the open bracket moves to the selling price, the
 * stop stays where it is, and the sell is stored with the id of the take-profit order, so the broker sync follows
 * it. A part of it: that part is sold now at the market price and the rest keeps its stop and target.
 */
import { dec } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import {
  getOrder, insertOrderEvent, updateOrderStatus, updateTradeLevels, type OrderRow, type TradeRow,
} from "../storage/office/orders.ts";
import type { OrderDraft } from "./order-draft.ts";
import { BROKER_STATUS_MAP, moveOrder, nowText, outcome, type Outcome, type OrderFlow } from "./order-types.ts";
import { sendClose, sharesLeft } from "./position-exits.ts";
import { isHalted } from "./system-halt.ts";
import { getOpenTrade } from "./trade-manager.ts";

const log = logger("execution.sell-submission");

/** What a PM sell recorded when it moved the take profit. */
export type TakeProfitMove = { target_broker_order_id: string; limit_price: string; original_target: number | null };

/** Submits a stored sell order. The caller holds the lock. */
export async function submitSell(
  flow: OrderFlow, order: OrderRow, draft: OrderDraft, action: string,
): Promise<Outcome> {
  const { db, broker } = flow;
  const { id: orderId, ticker, client_order_id: clientOrderId } = order;
  /** Marks the sell order as deferred and returns that result. */
  const deferred = (reason: string): Outcome => {
    db.transaction(() => {
      updateOrderStatus(db, { orderId, status: "deferred" });
      insertOrderEvent(db, { orderId, event: "deferred", detail: { reason } });
    });
    return outcome({
      status: "deferred", order_id: orderId, client_order_id: clientOrderId, reasons: [reason], action,
    });
  };

  const earlierSells = liveSells(flow, ticker, orderId);
  let bracketId: string | null;
  try {
    for (const sell of earlierSells) {
      if (await isLiveClose(flow, sell)) return deferred("A close of this position is already in progress");
    }
    bracketId = await findOpenBracketOrderId(flow, ticker);
  } catch (error) {
    log.warning(`Open orders of ${ticker} unreadable; sell ${clientOrderId} deferred: ${errorText(error)}`);
    return deferred(`Open orders unknown, broker unreadable: ${errorText(error)}`);
  }
  if (!bracketId) return deferred("No open bracket order found to modify take profit for sell");
  if (isHalted(db)) return deferred("System is halted"); // it may have halted while the broker answered

  const trade = getOpenTrade(db, ticker);
  if (trade && draft.quantity.lt(sharesLeft(trade))) {
    const target = targetBeforeSells(flow, trade.target_price, earlierSells);
    if (!trade.stop_price || !target) return deferred("The rest of the position has no stop or target to keep");
    if (!moveOrder(db, orderId, order.status, "submitting")) {
      return deferred(`Order ${orderId} changed while it was being sent`);
    }
    const sent = await sendClose(flow, trade, orderId, {
      qty: draft.quantity, orderType: "market", limitPrice: null, target: dec(target),
    });
    if (sent.ok || sent.status === "rejected") {
      db.transaction(() => { // the bracket they had moved is gone, sold or not
        supersede(flow, earlierSells, clientOrderId);
        if (target !== trade.target_price) updateTradeLevels(db, { tradeId: trade.id, targetPrice: target, events: eventsWithTarget(flow, trade, target, "portfolio_manager") });
      });
    }
    return outcome({
      status: sent.status, order_id: orderId, client_order_id: clientOrderId, action,
      ...(sent.ok ? { broker_order_id: sent.brokerOrderId } : { reasons: [`Broker error: ${sent.error}`] }),
    });
  }

  let takeProfitId: string;
  try {
    takeProfitId = await broker.moveTakeProfit(bracketId, draft.entry);
  } catch (error) {
    log.warning(`Take profit of ${ticker} not moved; sell ${clientOrderId} deferred: ${errorText(error)}`);
    return deferred(`The broker did not confirm the new take profit: ${errorText(error)}`);
  }

  db.transaction(() => {
    supersede(flow, earlierSells, clientOrderId);
    moveOrder(db, orderId, getOrder(db, orderId)!.status, "submitted", takeProfitId);
    insertOrderEvent(db, {
      orderId,
      event: "tp_modified_for_sell",
      detail: {
        target_broker_order_id: bracketId,
        limit_price: draft.entry.toString(),
        original_target: recordTarget(flow, bracketId, draft.entry.toNumber(), earlierSells),
      },
    });
  });
  return outcome({
    status: "submitted", order_id: orderId, client_order_id: clientOrderId, broker_order_id: takeProfitId, action,
  });
}

/** Marks as replaced the sells that had moved the take profit before this one. */
function supersede(flow: OrderFlow, earlierSells: OrderRow[], clientOrderId: string): void {
  for (const sell of earlierSells) {
    if (!moveOrder(flow.db, sell.id, sell.status, "superseded")) continue;
    insertOrderEvent(flow.db, {
      orderId: sell.id, event: "superseded", detail: { replaced_by_client_order_id: clientOrderId },
    });
  }
}

/** The trade's events plus one saying the target price changed. */
function eventsWithTarget(flow: OrderFlow, trade: TradeRow, target: number, actor: string): object[] {
  const events = trade.events_json ? JSON.parse(trade.events_json) : [];
  events.push({ ts: nowText(flow), event: "exit_levels_updated", actor, new_stop: null, new_target: target });
  return events;
}

/** The target a trade had before any of these sells moved it. */
function targetBeforeSells(flow: OrderFlow, target: number | null, earlierSells: OrderRow[]): number | null {
  let original = target;
  for (const sell of earlierSells) {
    const moved = takeProfitMove(flow, sell);
    // A target that differs from the sell's price was moved by the user: that one is the original.
    if (moved && "original_target" in moved && original === Number(moved.limit_price)) {
      original = moved.original_target;
    }
  }
  return original;
}

/** Stores the new target in the open trade; returns the target it had before any sell moved it. */
export function recordTarget(
  flow: OrderFlow, bracketId: string, target: number, earlierSells: OrderRow[], actor = "portfolio_manager",
): number | null {
  const { db } = flow;
  const trade = db.get<TradeRow>(
    "SELECT t.* FROM trades t JOIN orders o ON o.id = t.entry_order_id " +
      "WHERE t.closed_ts IS NULL AND o.broker_order_id = ?",
    bracketId,
  );
  if (!trade) return null;
  updateTradeLevels(db, { tradeId: trade.id, targetPrice: target, events: eventsWithTarget(flow, trade, target, actor) });
  return targetBeforeSells(flow, trade.target_price, earlierSells);
}

/** What a PM sell recorded when it moved the take profit; `null` for any other order. */
export function takeProfitMove(flow: OrderFlow, order: OrderRow): TakeProfitMove | null {
  const row = flow.db.get<{ detail_json: string }>(
    "SELECT detail_json FROM order_events WHERE order_id = ? AND event = 'tp_modified_for_sell' " +
      "ORDER BY id DESC LIMIT 1",
    order.id,
  );
  return row ? JSON.parse(row.detail_json) : null;
}

/** Whether a PM sell is still the working take profit of the open bracket; an unreadable broker throws. */
export async function isLiveTakeProfit(flow: OrderFlow, sell: OrderRow): Promise<boolean> {
  const moved = takeProfitMove(flow, sell);
  if (!moved || moved.target_broker_order_id !== (await findOpenBracketOrderId(flow, sell.ticker))) return false;
  const order = await flow.broker.getOrder(sell.broker_order_id!);
  const status = order?.status.toLowerCase() ?? "";
  // A replaced order is over, even if the map calls it "submitted" for an entry.
  return status !== "replaced" && BROKER_STATUS_MAP[status] === "submitted";
}

/** The other sells of a ticker already sent, or being sent, to the broker. */
function liveSells(flow: OrderFlow, ticker: string, exceptId: number): OrderRow[] {
  return flow.db.all<OrderRow>(
    "SELECT * FROM orders WHERE ticker = ? AND side = 'sell' AND status IN ('submitted', 'submitting') AND id != ?",
    ticker.toUpperCase(), exceptId,
  );
}

/** Whether a sell is a close the broker has, not a moved take profit; an unreadable broker throws. */
async function isLiveClose(flow: OrderFlow, sell: OrderRow): Promise<boolean> {
  if (takeProfitMove(flow, sell)) return false;
  return Boolean(sell.broker_order_id) || (await flow.broker.findByClientId(sell.client_order_id)) !== null;
}

/** The broker order id of the active bracket order of a ticker. */
async function findOpenBracketOrderId(flow: OrderFlow, ticker: string): Promise<string | null> {
  const row = flow.db.get<{ broker_order_id: string | null }>(
    "SELECT broker_order_id FROM orders WHERE ticker = ? AND side = 'buy' AND broker_order_id IS NOT NULL " +
      "AND status IN ('submitted', 'open', 'filled') ORDER BY id DESC LIMIT 1",
    ticker.toUpperCase(),
  );
  if (row?.broker_order_id) return row.broker_order_id;
  const open = await flow.broker.getOpenOrders(ticker.toUpperCase());
  return open[0]?.id ?? null;
}

/** Gives a final status to the PM sells (a moved take profit) whose trade is closed. */
export function finishSellsOfClosedTrades(flow: OrderFlow): void {
  const { db } = flow;
  const sells = db.all<{ id: number; ticker: string; created_ts: string }>(
    "SELECT id, ticker, created_ts FROM orders WHERE status = 'submitted' " +
      "AND id IN (SELECT order_id FROM order_events WHERE event = 'tp_modified_for_sell')",
  );
  for (const sell of sells) {
    // The trade that was open when the sell was created, not a newer one. julianday because the broker and the
    // office write times in different formats.
    const trade = db.get<{ closed_ts: string | null; exit_reason: string | null }>(
      "SELECT closed_ts, exit_reason FROM trades WHERE ticker = ? AND julianday(opened_ts) <= julianday(?) " +
        "ORDER BY id DESC LIMIT 1",
      sell.ticker, sell.created_ts,
    );
    if (!trade || trade.closed_ts === null) continue;
    const status = trade.exit_reason === "tp" ? "filled" : "cancelled";
    db.transaction(() => {
      updateOrderStatus(db, { orderId: sell.id, status });
      insertOrderEvent(db, { orderId: sell.id, event: status, detail: { exit_reason: trade.exit_reason } });
    });
  }
}
