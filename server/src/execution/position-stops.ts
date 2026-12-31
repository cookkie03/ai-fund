/**
 * Comparing the open trades with the broker: shares bought, live stops and targets, positions without a stop,
 * and the trades whose position is gone, closed with the price of the sale that closed them.
 */
import type { LiveExits, Order, Sale } from "../brokers/types.ts";
import { parseIso } from "../clock.ts";
import { dec, type Decimal } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import {
  correctTradeQuantity, getOrder, getTrade, setExitPrice, updateTradeLevels, type ExitReason, type TradeRow,
} from "../storage/office/orders.ts";
import { addInbox } from "../storage/office/versions.ts";
import { nowText, type OrderFlow } from "./order-types.ts";
import { recordExitFill } from "./trade-exits.ts";

const log = logger("execution.position-stops");

/** Each check costs at least one broker request per open position, and the broker limits the requests. */
export const STOP_CHECK_SECONDS = 300;

type EntryTrade = {
  id: number; ticker: string; qty: number; closed_qty: number | null; broker_order_id: string;
};

/** Whether the stops have to be compared with the broker again. */
export function stopCheckIsDue(flow: OrderFlow): boolean {
  if (flow.stopsCheckedAt === null) return true;
  return Math.abs(flow.clock().getTime() - flow.stopsCheckedAt) >= STOP_CHECK_SECONDS * 1000;
}

/** How many shares of the trade are still open. */
const sharesLeft = (trade: { qty: number; closed_qty: number | null }): Decimal =>
  dec(trade.qty).minus(dec(trade.closed_qty || 0));

/** The list of events saved on a trade. */
const eventsOf = (trade: { events_json: string | null }): any[] =>
  trade.events_json ? JSON.parse(trade.events_json) : [];

/**
 * Shares of each open trade that no live stop protects, by trade id; what cannot be read is left out.
 * The caller holds the lock.
 */
export async function sharesWithoutStop(flow: OrderFlow): Promise<Map<number, Decimal>> {
  const { db, broker } = flow;
  flow.stopsCheckedAt = flow.clock().getTime();
  await correctBoughtQuantities(flow);
  await priceTradesClosedWithoutPrice(flow);
  flow.liveExits = new Map();
  let exitsRead = false;
  try {
    flow.liveExits = await broker.liveExits();
    exitsRead = true;
  } catch (error) {
    log.warning(`Stops and targets unreadable at the broker: ${errorText(error)}`);
  }

  const missing = new Map<number, Decimal>();
  const byOwnStop = new Map<string, Decimal>(); // shares protected by the stop of their own entry order
  const rows = db.all<EntryTrade>(
    "SELECT t.id, UPPER(t.ticker) AS ticker, t.qty, t.closed_qty, o.broker_order_id FROM trades t " +
      "JOIN orders o ON o.id = t.entry_order_id WHERE t.closed_ts IS NULL AND o.broker_order_id IS NOT NULL " +
      "ORDER BY t.id",
  );
  for (const trade of rows) {
    const { ticker } = trade;
    // A close removed the stop to sell the shares; if it ends unfilled, the next check says so.
    if (hasCloseAtBroker(flow, ticker)) continue;
    let covered: Decimal;
    try {
      covered = await broker.liveStopQuantity(trade.broker_order_id);
    } catch (error) {
      log.warning(`Stop of ${ticker} unreadable at the broker: ${errorText(error)}`);
      continue;
    }
    const remaining = sharesLeft(trade);
    byOwnStop.set(ticker, covered.plus(byOwnStop.get(ticker) ?? 0));
    if (covered.gte(remaining)) missing.set(trade.id, dec(0));
    // Otherwise a stop placed by hand could be there: unknown, not missing.
    else if (exitsRead) missing.set(trade.id, remaining.minus(covered));
  }
  countStopsPlacedByHand(flow, rows, missing, byOwnStop);
  return missing;
}

/** Takes from `missing` the shares protected by other stops of the ticker, and stores the level of that stop. */
function countStopsPlacedByHand(
  flow: OrderFlow, rows: EntryTrade[], missing: Map<number, Decimal>, byOwnStop: Map<string, Decimal>,
): void {
  for (const [ticker, exits] of flow.liveExits) {
    let spare = exits.stop_quantity.minus(byOwnStop.get(ticker) ?? 0);
    for (const trade of rows) {
      const unprotected = missing.get(trade.id);
      if (trade.ticker !== ticker || spare.lte(0) || !unprotected || unprotected.isZero()) continue;
      const covered = spare.lt(unprotected) ? spare : unprotected;
      spare = spare.minus(covered);
      const left = unprotected.minus(covered);
      missing.set(trade.id, left);
      if (left.isZero()) storeExitsPlacedByHand(flow, trade.id, exits);
    }
  }
}

/** The trade shows the stop and the target that really work at the broker, not those of its expired order. */
function storeExitsPlacedByHand(flow: OrderFlow, tradeId: number, exits: LiveExits): void {
  const trade = getTrade(flow.db, tradeId);
  if (!trade || !exits.stop) return;
  const stop = exits.stop.toNumber();
  const target = exits.target ? exits.target.toNumber() : null;
  if (trade.stop_price === stop && (target === null || target === trade.target_price)) return;
  const events = eventsOf(trade);
  events.push({ ts: nowText(flow), event: "exits_found_at_broker", stop, target });
  updateTradeLevels(flow.db, { tradeId, stopPrice: stop, targetPrice: target, events });
}

/** A buy filled in several pieces may have been stored with the last one only: reads the total from its order. */
async function correctBoughtQuantities(flow: OrderFlow): Promise<void> {
  const { db, broker } = flow;
  const rows = db.all<TradeRow & { broker_order_id: string }>(
    "SELECT t.*, o.broker_order_id FROM trades t JOIN orders o ON o.id = t.entry_order_id " +
      "WHERE o.broker_order_id IS NOT NULL AND ((t.closed_ts IS NULL AND COALESCE(t.closed_qty, 0) = 0) " +
      "OR (t.exit_reason = 'reconciled_unknown' AND t.exit_price IS NULL AND t.realized_pnl IS NULL))",
  );
  for (const trade of rows) {
    if (flow.quantitiesChecked.has(trade.id)) continue;
    let order: Order | null;
    try {
      order = await broker.getOrder(trade.broker_order_id);
    } catch (error) {
      log.warning(`Entry order of ${trade.ticker} unreadable at the broker: ${errorText(error)}`);
      continue; // tried again at the next check
    }
    flow.quantitiesChecked.add(trade.id);
    // After a partial sale the order is the one that protects the rest, not the buy.
    if (order?.side?.toLowerCase() !== "buy") continue;
    const price = order.average_fill_price;
    const bought = order.filled_quantity.toNumber();
    if (!price || bought <= trade.qty) continue;
    const events = eventsOf(trade);
    events.push({ ts: nowText(flow), event: "quantity_corrected", from: trade.qty, to: bought });
    db.transaction(() => {
      correctTradeQuantity(db, { tradeId: trade.id, qty: bought, entryPrice: price.toNumber(), events });
      addInbox(db, {
        kind: "trade_quantity_corrected",
        text: `Trade ${trade.id} on ${trade.ticker}: ${bought} shares bought, not ${trade.qty}. ` +
          "Corrected from the broker's order.",
      });
    });
  }
}

/** True when a sell for this ticker is still working at the broker. */
function hasCloseAtBroker(flow: OrderFlow, ticker: string): boolean {
  return flow.db.get(
    "SELECT 1 FROM orders WHERE ticker = ? AND side = 'sell' AND status = 'submitted' " +
      "AND broker_order_id IS NOT NULL " +
      // A sell that moved the take profit left the stop where it was.
      "AND id NOT IN (SELECT order_id FROM order_events WHERE event = 'tp_modified_for_sell')",
    ticker,
  ) !== undefined;
}

/** Warns when the shares without a stop change; the last warning is kept in the trade, so a restart does not repeat it. */
export function reportMissingStops(flow: OrderFlow, missing: Map<number, Decimal>, held: Set<string>): void {
  const { db } = flow;
  for (const [tradeId, shares] of missing) {
    const trade = getTrade(db, tradeId);
    if (!trade || trade.closed_ts !== null || !held.has(trade.ticker.toUpperCase())) continue;
    const events = eventsOf(trade);
    const known = events.findLast((event) => event.event === "shares_without_stop")?.qty ?? 0;
    if (shares.toNumber() === known) continue;
    events.push({ ts: nowText(flow), event: "shares_without_stop", qty: shares.toNumber() });
    db.transaction(() => {
      updateTradeLevels(db, { tradeId, events });
      if (shares.gt(0)) {
        addInbox(db, {
          kind: "position_without_stop",
          text: `Position without a stop: ${shares.toFixed()} shares of ${trade.ticker} have no stop at the broker. ` +
            "Set a stop there or close the position.",
        });
      }
    });
  }
}

/**
 * The sales that closed `shares`, as one sale at their average price; `null` when they do not cover all of them.
 * Only sales between `opened` and `closed` count, from the newest back: 6 at 10 and 4 at 20 give 10 at 14.
 */
export function closingSale(sales: Sale[], shares: Decimal, opened: Date, closed: Date | null = null): Sale | null {
  const newestFirst = sales
    .map((sale) => ({ sale, at: parseIso(sale.filled_at).getTime() }))
    .sort((a, b) => b.at - a.at);
  let left = shares;
  let value = dec(0);
  const used: Sale[] = [];
  for (const { sale, at } of newestFirst) {
    if (left.lte(0) || at < opened.getTime()) break;
    if (closed && at > closed.getTime()) continue;
    const part = left.lt(sale.quantity) ? left : sale.quantity;
    value = value.plus(part.times(sale.price));
    left = left.minus(part);
    used.push(sale);
  }
  if (shares.lte(0) || left.gt(0)) return null;
  const kinds = new Set(used.map((sale) => sale.kind));
  const kind = kinds.size === 1 ? used[0]!.kind : "other";
  return { quantity: shares, price: value.div(shares), filled_at: used[0]!.filled_at, kind };
}

type Exit = { price: number | null; reason: ExitReason; ts: string | null };

/** Closes the open trades whose position no longer exists at the broker. The caller holds the lock. */
export async function closeTradesWithoutPosition(flow: OrderFlow, held: Set<string>): Promise<void> {
  const rows = flow.db.all<TradeRow>("SELECT * FROM trades WHERE closed_ts IS NULL");
  const gone = rows.filter((trade) => !held.has(trade.ticker.toUpperCase()));
  const shares = new Map<string, Decimal>();
  for (const trade of gone) {
    const ticker = trade.ticker.toUpperCase();
    shares.set(ticker, sharesLeft(trade).plus(shares.get(ticker) ?? 0));
  }
  for (const trade of gone) {
    const ticker = trade.ticker.toUpperCase();
    let exit: Exit;
    try {
      exit = await exitOf(flow, trade, shares.get(ticker)!);
    } catch (error) {
      // A trade closed without its price stays without a result: better to try again at the next sync.
      log.warning(`Sale that closed ${ticker} unreadable at the broker: ${errorText(error)}`);
      continue;
    }
    if (getTrade(flow.db, trade.id)!.closed_ts !== null) continue; // closed while the broker answered
    recordExitFill(flow.trades, {
      tradeId: trade.id, exitPrice: exit.price, exitReason: exit.reason, ts: exit.ts || nowText(flow),
    });
  }
}

/** Price, reason and time of the sale that closed a trade; `shares` are those of all the trades closed with it. */
async function exitOf(flow: OrderFlow, trade: TradeRow, shares: Decimal): Promise<Exit> {
  const parentId = getOrder(flow.db, trade.entry_order_id)?.broker_order_id;
  const parent = parentId ? await flow.broker.getOrder(parentId) : null;
  for (const leg of parent?.legs ?? []) {
    if (leg.status !== "fill" && leg.status !== "filled") continue;
    const price = leg.average_fill_price;
    if (!price || !["limit", "stop", "stop_limit"].includes(leg.order_type ?? "")) continue;
    return { price: price.toNumber(), reason: leg.order_type === "limit" ? "tp" : "sl", ts: leg.filled_at };
  }
  const sale = closingSale(await flow.broker.finishedSells(trade.ticker), shares, parseIso(trade.opened_ts));
  if (!sale) return { price: null, reason: "reconciled_unknown", ts: null };
  const reason = sale.kind === "stop" ? "sl" : sale.kind === "target" ? "tp" : "reconciled_unknown";
  return { price: sale.price.toNumber(), reason, ts: sale.filled_at };
}

/** A trade closed without its price (sold by hand): looks once for the sale at the broker. */
async function priceTradesClosedWithoutPrice(flow: OrderFlow): Promise<void> {
  const { db } = flow;
  const rows = db.all<TradeRow>(
    "SELECT * FROM trades WHERE closed_ts IS NOT NULL AND exit_price IS NULL AND realized_pnl IS NULL " +
      "AND exit_reason = 'reconciled_unknown'",
  );
  for (const trade of rows) {
    if (flow.exitsChecked.has(trade.id)) continue;
    const shares = rows
      .filter((other) => other.ticker === trade.ticker && other.closed_ts === trade.closed_ts)
      .reduce((total, other) => total.plus(other.qty), dec(0));
    let sales: Sale[];
    try {
      sales = await flow.broker.finishedSells(trade.ticker);
    } catch (error) {
      log.warning(`Sales of ${trade.ticker} unreadable at the broker: ${errorText(error)}`);
      continue; // tried again at the next check
    }
    flow.exitsChecked.add(trade.id);
    const sale = closingSale(sales, shares, parseIso(trade.opened_ts), parseIso(trade.closed_ts!));
    if (!sale) continue;
    const price = sale.price.toNumber();
    db.transaction(() => {
      setExitPrice(db, { tradeId: trade.id, exitPrice: price, realizedPnl: (price - trade.entry_price) * trade.qty });
      addInbox(db, {
        kind: "trade_exit_price_found",
        text: `Trade ${trade.id} on ${trade.ticker}: sold at ${sale.price.toFixed(2)}.`,
      });
    });
  }
}
