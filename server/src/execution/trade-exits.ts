/** Closing trades: exit fills, partial exits, changes of stop and target, and the trailing stop on new prices. */
import { toIso } from "../clock.ts";
import { dec, type Decimal } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import {
  addTradePartialClose, closeTrade, getOrder, getTrade, insertOrderEvent, updateTradeLevels, type ExitReason,
} from "../storage/office/orders.ts";
import { queueTradeReview } from "../storage/office/reviews.ts";
import { addInbox } from "../storage/office/versions.ts";
import {
  emitPortfolioUpdated, emitPositionChanged, emitTradeEvent, getOpenTrade, loadOpenTrades, type TradeManager,
} from "./trade-manager.ts";
import { nextTrailingStop, type TrailingResult } from "./trailing.ts";

const log = logger("execution.trade-exits");

/** A number as the stored messages write it: whole numbers keep one decimal. */
function floatText(value: number): string {
  return Number.isInteger(value) ? value.toFixed(1) : String(value);
}

/** Closes an open trade; an unknown exit price is `null` and leaves the result unknown. */
export function recordExitFill(manager: TradeManager, exit: {
  tradeId: number;
  exitPrice: Decimal.Value | null;
  exitReason: ExitReason;
  ts?: string;
}): void {
  const { db } = manager;
  const { tradeId, exitReason } = exit;
  const trade = getTrade(db, tradeId);
  if (!trade) throw new Error(`Trade ${tradeId} not found`);

  const nowTs = exit.ts || toIso(manager.clock());
  const price = exit.exitPrice === null ? null : dec(exit.exitPrice);
  const priceNumber = price?.toNumber() ?? null;

  const events = trade.events_json ? JSON.parse(trade.events_json) : [];
  events.push({ ts: nowTs, event: `exit_${exitReason}`, price: priceNumber, reason: exitReason });

  let pnl = trade.realized_pnl ?? 0;
  if (priceNumber !== null) pnl += (priceNumber - trade.entry_price) * Math.max(trade.qty - (trade.closed_qty ?? 0), 0);
  closeTrade(db, {
    tradeId,
    exitPrice: priceNumber,
    exitReason,
    closedTs: nowTs,
    events,
    realizedPnl: priceNumber === null ? null : pnl,
    closedQty: trade.qty,
  });

  const ticker = trade.ticker;
  manager.trailingStates.delete(ticker);
  manager.untrailed.delete(ticker);
  manager.tradeIds.delete(ticker);
  manager.tradeOrders.delete(ticker);

  let text = `Trade ${tradeId} on ${ticker} closed via ${exitReason} at ${price}`;
  if (price === null) {
    text = `Trade ${tradeId} on ${ticker} closed for reconciliation: broker position missing but fill not reconstructable`;
  } else if (exitReason === "reconciled_unknown") {
    text = `Trade ${tradeId} on ${ticker} closed at the broker at ${price.toFixed(2)}`;
  }
  addInbox(db, { kind: "order_executed", text, ts: nowTs });

  emitTradeEvent(manager, "trade.closed", `trade:${tradeId}`, {
    trade_id: tradeId, ticker, exit_price: priceNumber, exit_reason: exitReason, closed_ts: nowTs,
  });
  emitPositionChanged(manager, ticker, tradeId, "closed", { exit_reason: exitReason });
  emitPortfolioUpdated(manager, "trade.closed", ticker);
  queueReview(manager, tradeId, ticker, nowTs);
}

/** Asks the ticker agent for a review and wakes the scheduler. */
function queueReview(manager: TradeManager, tradeId: number, ticker: string, nowTs: string): void {
  const taskId = queueTradeReview(manager.db, { tradeId, ticker, nowTs });
  if (taskId === null) return;
  const payload = { task_id: taskId, ticker, source: "trade_review" };
  emitTradeEvent(manager, "task.enqueued", `task:${taskId}`, payload);
}

/** Sells part of an open trade: less open quantity, more realized profit. */
export function recordPartialExit(
  manager: TradeManager, tradeId: number, qty: Decimal.Value, price: Decimal.Value, ts?: string,
): void {
  const { db } = manager;
  const trade = getTrade(db, tradeId);
  if (!trade || trade.closed_ts !== null) throw new Error(`Open trade ${tradeId} not found`);
  const sold = dec(qty).toNumber();
  const soldAt = dec(price).toNumber();
  const remaining = trade.qty - (trade.closed_qty ?? 0);
  if (sold <= 0 || sold > remaining + 1e-9) {
    throw new Error(`Invalid partial quantity ${floatText(sold)}: remaining ${floatText(remaining)}`);
  }
  const nowTs = ts || toIso(manager.clock());
  const events = trade.events_json ? JSON.parse(trade.events_json) : [];
  events.push({ ts: nowTs, event: "partial_exit", price: soldAt, qty: sold, reason: "pm_sell" });
  addTradePartialClose(db, { tradeId, qty: sold, pnl: (soldAt - trade.entry_price) * sold, events });
  const ticker = trade.ticker;
  addInbox(db, {
    kind: "order_executed",
    text: `Trade ${tradeId} on ${ticker} reduced by ${floatText(sold)} @ ${floatText(soldAt)}`,
    ts: nowTs,
  });
  emitTradeEvent(manager, "trade.reduced", `trade:${tradeId}`, {
    trade_id: tradeId, ticker, qty: sold, price: soldAt, ts: nowTs,
  });
  emitPositionChanged(manager, ticker, tradeId, "reduced", { qty_closed: sold, price: soldAt });
  emitPortfolioUpdated(manager, "trade.reduced", ticker);
}

/**
 * Moves the stop and target of the open trade: the broker first, then the record. A broker error is thrown
 * and nothing is recorded. The caller holds the order lock.
 */
export async function setExitLevels(manager: TradeManager, ticker: string, levels: {
  stop?: Decimal | null;
  target?: Decimal | null;
  actor?: string;
}): Promise<{ trade_id: number; stop_price: number | null; target_price: number | null }> {
  const { db, broker } = manager;
  const symbol = ticker.toUpperCase();
  const stop = levels.stop ?? null;
  const target = levels.target ?? null;
  const open = getOpenTrade(db, symbol);
  if (!open) throw new Error(`No open trade for ${symbol}`);
  const order = getOrder(db, open.entry_order_id);
  if (order?.broker_order_id) {
    if (stop) await broker.moveStop(order.broker_order_id, stop);
    if (target) await broker.moveTakeProfit(order.broker_order_id, target);
  }
  if (order) {
    insertOrderEvent(db, {
      orderId: order.id,
      event: "modify_exit",
      detail: { new_stop: stop?.toString() ?? null, new_target: target?.toString() ?? null, reason: "manual" },
    });
  }
  const trade = getTrade(db, open.id)!; // read again after the broker calls
  const events = trade.events_json ? JSON.parse(trade.events_json) : [];
  events.push({
    ts: toIso(manager.clock()), event: "exit_levels_updated", actor: levels.actor ?? "trade_manager",
    new_stop: stop?.toNumber() ?? null, new_target: target?.toNumber() ?? null,
  });
  updateTradeLevels(db, {
    tradeId: trade.id, stopPrice: stop?.toNumber() ?? null, targetPrice: target?.toNumber() ?? null, events,
  });
  const state = manager.trailingStates.get(symbol);
  if (state && stop) manager.trailingStates.set(symbol, { ...state, stop });
  emitPositionChanged(manager, symbol, trade.id, "exit_levels");
  const updated = getTrade(db, trade.id)!;
  return { trade_id: trade.id, stop_price: updated.stop_price, target_price: updated.target_price };
}

/**
 * Trails the stop of the open trade on a new price, without any model: the broker is moved first and the new
 * stop recorded only once it holds it. `null` when nothing is trailed. The caller holds the order lock.
 */
export async function onPrice(manager: TradeManager, ticker: string, price: Decimal.Value): Promise<TrailingResult | null> {
  const { db, broker } = manager;
  const symbol = ticker.toUpperCase();
  let state = manager.trailingStates.get(symbol);
  if (!state) {
    loadOpenTrades(manager);
    state = manager.trailingStates.get(symbol);
    if (!state) return null;
  }
  if (manager.untrailed.has(symbol)) return null;

  const current = dec(price);
  const result = nextTrailingStop(state, current);
  if (!result.stopChanged) {
    manager.trailingStates.set(symbol, result.state);
    return result;
  }

  const tradeId = manager.tradeIds.get(symbol);
  const orderId = manager.tradeOrders.get(symbol);
  const brokerOrderId = orderId === undefined ? null : getOrder(db, orderId)?.broker_order_id;
  if (orderId === undefined || !brokerOrderId) {
    log.warning(`No broker order for the trade on ${symbol}: stop not trailed`);
    return null;
  }

  const stop = result.state.stop;
  const stopText = stop.toFixed(2); // trailed stops are in cents
  try {
    await broker.moveStop(brokerOrderId, stop);
  } catch (error) {
    log.warning(`Trailing stop of ${symbol} to ${stopText} failed at the broker: ${errorText(error)}`);
    recordStopFailure(manager, orderId, tradeId, symbol, stopText, current, errorText(error));
    return null;
  }

  manager.trailingStates.set(symbol, result.state);
  insertOrderEvent(db, { orderId, event: "modify_stop", detail: { new_stop: stopText, price: current.toString() } });
  const trade = tradeId === undefined ? null : getTrade(db, tradeId);
  if (trade) {
    const events = trade.events_json ? JSON.parse(trade.events_json) : [];
    events.push({
      ts: toIso(manager.clock()), event: "trailing_stop_updated", price: current.toNumber(),
      new_stop: stop.toNumber(), active: result.state.active,
    });
    updateTradeLevels(db, { tradeId: trade.id, stopPrice: stop.toNumber(), events });
    emitPositionChanged(manager, symbol, trade.id, "trailing_stop");
  }
  return result;
}

/** Records a stop the broker did not move, without repeating it at every sync; tells the user if it goes on. */
function recordStopFailure(
  manager: TradeManager, orderId: number, tradeId: number | undefined, ticker: string, stop: string,
  price: Decimal, error: string,
): void {
  const { db } = manager;
  const failures = db.all<{ event: string; detail_json: string }>(
    "SELECT event, detail_json FROM order_events WHERE order_id = ? " +
      "AND event IN ('modify_stop_failed', 'modify_stop_reported') " +
      "AND id > (SELECT COALESCE(MAX(id), 0) FROM order_events WHERE order_id = ? AND event = 'modify_stop') " +
      "ORDER BY id",
    orderId, orderId,
  );
  const failed = failures.filter((row) => row.event === "modify_stop_failed");
  const last = failed.length ? JSON.parse(failed.at(-1)!.detail_json) : null;
  if (!last || last.new_stop !== stop || last.error !== error) {
    insertOrderEvent(db, { orderId, event: "modify_stop_failed", detail: { new_stop: stop, price: price.toString(), error } });
  }
  // The first failure is only a delay: the next sync tries again.
  if (!last || failures.some((row) => row.event === "modify_stop_reported")) return;
  const trade = tradeId === undefined ? null : getTrade(db, tradeId);
  const current = !trade ? "unknown" : trade.stop_price === null ? "None" : floatText(trade.stop_price);
  db.transaction(() => {
    insertOrderEvent(db, { orderId, event: "modify_stop_reported", detail: { new_stop: stop } });
    addInbox(db, {
      kind: "stop_not_moved",
      text: `The stop of ${ticker} should rise to ${stop}, but the broker keeps refusing or not answering: ` +
        `it stays at ${current}. The engine keeps trying. Last error: ${error}`,
    });
  });
}
