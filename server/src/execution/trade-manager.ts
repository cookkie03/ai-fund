/** The open trades: their trailing state, restored from the database, and the trade opened by an entry fill. */
import { toIso, type Clock } from "../clock.ts";
import { dec, type Decimal } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import type { Broker } from "../brokers/types.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { getOrder, getTrade, insertOrderEvent, insertTrade, updateOrderStatus, type TradeRow } from "../storage/office/orders.ts";
import { getTickerState, parseStateJson } from "../storage/office/tickers.ts";
import { addInbox } from "../storage/office/versions.ts";
import { parseDraftJson } from "./order-draft.ts";
import { DEFAULT_K_TRAIL, DEFAULT_K_TRAIL_ACT, trailingState, type TrailingState } from "./trailing.ts";

const log = logger("execution.trade-manager");

/** Memory of the open trades by ticker, all of it rebuildable from the database. */
export type TradeManager = {
  db: OfficeDb;
  broker: Broker;
  clock: Clock;
  trailingStates: Map<string, TrailingState>;
  tradeIds: Map<string, number>;
  tradeOrders: Map<string, number>;
  /** Tickers whose stop or ATR is a placeholder: never trailed at the broker. */
  untrailed: Set<string>;
};

/** Builds the trade manager and restores the trailing state of the open trades. */
export function createTradeManager(db: OfficeDb, broker: Broker, clock: Clock): TradeManager {
  const manager: TradeManager = {
    db, broker, clock,
    trailingStates: new Map(), tradeIds: new Map(), tradeOrders: new Map(), untrailed: new Set(),
  };
  loadOpenTrades(manager);
  return manager;
}

/**
 * Whether a trade's stop and ATR are real, so its stop may trail at the broker. The entry event says where they
 * came from; for older trades the ATR is real only when the order's draft carries it.
 */
function levelsKnown(events: any[], draftAtrKnown: boolean): boolean {
  const entry = events.find((event) => event.event === "entry_filled");
  if (entry && "stop_source" in entry && "atr_source" in entry) {
    return entry.stop_source !== "fallback" && entry.atr_source !== "fallback";
  }
  return draftAtrKnown;
}

/** Restores the trailing state of every open trade from its order draft and its events. */
export function loadOpenTrades(manager: TradeManager): void {
  const rows = manager.db.all<TradeRow>("SELECT * FROM trades WHERE closed_ts IS NULL ORDER BY id ASC");
  for (const row of rows) {
    const ticker = row.ticker;
    manager.tradeIds.set(ticker, row.id);
    manager.tradeOrders.set(ticker, row.entry_order_id);

    const order = getOrder(manager.db, row.entry_order_id);
    const entry = dec(row.entry_price);
    let atr = dec("1.0");
    let kTrailAct = DEFAULT_K_TRAIL_ACT;
    let kTrail = DEFAULT_K_TRAIL;
    let stop = entry.minus(dec("2.0").times(atr));
    let draftAtrKnown = false;
    if (order?.draft_json) {
      try {
        const draft = parseDraftJson(order.draft_json);
        if (draft.stop) stop = dec(draft.stop);
        if (draft.atr) {
          atr = dec(draft.atr);
          draftAtrKnown = true;
        }
      } catch (error) {
        log.warning(`Draft of order ${row.entry_order_id} unreadable restoring trade ${row.id}: ${errorText(error)}`);
      }
    }

    const events = row.events_json ? JSON.parse(row.events_json) : [];
    if (!levelsKnown(events, draftAtrKnown)) {
      if (!manager.untrailed.has(ticker)) {
        log.warning(`Trade ${row.id} on ${ticker} has no real stop or ATR: its stop never trails`);
      }
      manager.untrailed.add(ticker);
    } else {
      manager.untrailed.delete(ticker);
    }
    let highest = entry;
    let active = false;
    for (const event of events) {
      if (event.atr) atr = dec(event.atr);
      if (event.k_trail_act) kTrailAct = dec(event.k_trail_act);
      if (event.k_trail) kTrail = dec(event.k_trail);
      if (event.price && dec(event.price).gt(highest)) highest = dec(event.price);
      if (event.new_stop) stop = dec(event.new_stop);
      if (event.active) active = true;
    }
    manager.trailingStates.set(ticker, trailingState({ entry, atr, kTrailAct, kTrail, active, highest, stop }));
  }
}

/** Publishes an event of the trade manager. */
export function emitTradeEvent(manager: TradeManager, type: string, subject: string, payload: object): void {
  manager.db.eventLog?.append({ type, subject, payload, actor: "trade_manager" });
}

/** Publishes what is left of a position after a change to its trade. */
export function emitPositionChanged(
  manager: TradeManager, ticker: string, tradeId: number, change: string, extra: object = {},
): void {
  const trade = getTrade(manager.db, tradeId);
  emitTradeEvent(manager, "position.changed", `position:${ticker}`, {
    ticker,
    trade_id: tradeId,
    change,
    qty_remaining: trade && trade.closed_ts === null ? Math.max(trade.qty - (trade.closed_qty ?? 0), 0) : 0,
    stop_price: trade?.stop_price ?? null,
    target_price: trade?.target_price ?? null,
    ...extra,
  });
}

/** Tells the cockpit that the portfolio changed. */
export function emitPortfolioUpdated(manager: TradeManager, reason: string, ticker: string): void {
  emitTradeEvent(manager, "portfolio.updated", "portfolio", { reason, ticker });
}

/**
 * The agent that proposed the trade, from the ticker's shared state: the `buy` suggestion with the highest
 * conviction, otherwise the author of the decision; `null` when unknown, never an invented name.
 */
function resolveProposedBy(state: any): string | null {
  if (!state) return null;
  let best: { conviction: number; agent: string } | null = null;
  for (const [agent, suggestion] of Object.entries<any>(state.suggestions ?? {})) {
    if (typeof suggestion !== "object" || suggestion === null) continue;
    if (String(suggestion.direction ?? "").toLowerCase() !== "buy") continue;
    const conviction = Number(suggestion.conviction || 0);
    if (Number.isNaN(conviction)) throw new Error(`Unreadable conviction of ${agent}`);
    if (!best || conviction > best.conviction) best = { conviction, agent };
  }
  if (best) return best.agent;
  const decision = state.decision;
  if (typeof decision !== "object" || decision === null || Array.isArray(decision)) return null;
  return decision.proposed_by || (Object.keys(decision).length ? "portfolio_manager" : null);
}

/** The agent that proposed the trade on this ticker, or null when unknown. */
function proposedBy(manager: TradeManager, ticker: string): string | null {
  const row = getTickerState(manager.db, ticker);
  if (!row?.state_json) return null;
  try {
    return resolveProposedBy(parseStateJson(row));
  } catch (error) {
    log.warning(`Ticker state unreadable, proposer unknown: ${errorText(error)}`);
    return null;
  }
}

/** Opens the trade of a filled entry order, starts its trailing state and returns the trade id. */
export function recordEntryFill(manager: TradeManager, fill: {
  orderId: number;
  fillPrice: Decimal.Value;
  qty: Decimal.Value;
  ts?: string;
  ticker?: string;
}): number {
  const { db } = manager;
  const orderId = fill.orderId;
  const order = getOrder(db, orderId);
  if (!order) throw new Error(`Order ${orderId} not found in database`);

  const ticker = (fill.ticker || order.ticker).toUpperCase();
  const nowTs = fill.ts || toIso(manager.clock());
  const price = dec(fill.fillPrice);
  const qty = dec(fill.qty);

  let atr: Decimal | null = null;
  let stop: Decimal | null = null;
  let target: Decimal | null = null;
  if (order.draft_json) {
    try {
      const draft = parseDraftJson(order.draft_json);
      if (draft.atr) atr = dec(draft.atr);
      if (draft.stop) stop = dec(draft.stop);
      if (draft.take_profit) target = dec(draft.take_profit);
    } catch (error) {
      log.warning(`Draft of order ${orderId} unreadable at entry fill: ${errorText(error)}`);
    }
  }
  const atrSource = atr ? "draft" : "fallback";
  const stopSource = stop ? "draft" : "fallback";
  atr ??= dec("1.0");
  if (!stop) {
    // No real stop known: record a placeholder and say so, never pass it off as the bracket's stop.
    stop = price.minus(dec("2.0").times(atr));
    addInbox(db, {
      kind: "trade_levels_unknown",
      text: `Trade on ${ticker} opened without a readable stop from order ${orderId}: ` +
        `showing a placeholder stop ${stop}; check the bracket at the broker.`,
      ts: nowTs,
    });
  }

  const tradeId = insertTrade(db, {
    ticker,
    entryOrderId: orderId,
    entryPrice: price.toNumber(),
    qty: qty.toNumber(),
    openedTs: nowTs,
    events: [{
      ts: nowTs,
      event: "entry_filled",
      price: price.toNumber(),
      qty: qty.toNumber(),
      atr: atr.toNumber(),
      k_trail_act: DEFAULT_K_TRAIL_ACT.toNumber(),
      k_trail: DEFAULT_K_TRAIL.toNumber(),
      stop: stop.toNumber(),
      stop_source: stopSource,
      atr_source: atrSource,
    }],
    stopPrice: stop.toNumber(),
    targetPrice: target?.toNumber() ?? null,
    initialStop: stop.toNumber(),
    proposedBy: proposedBy(manager, ticker),
  });

  manager.trailingStates.set(ticker, trailingState({
    entry: price, atr, kTrailAct: DEFAULT_K_TRAIL_ACT, kTrail: DEFAULT_K_TRAIL, active: false, highest: price, stop,
  }));
  if (stopSource === "fallback" || atrSource === "fallback") {
    manager.untrailed.add(ticker);
    log.warning(`Trade ${tradeId} on ${ticker} has placeholder levels: no trailing stop`);
  } else {
    manager.untrailed.delete(ticker);
  }
  manager.tradeIds.set(ticker, tradeId);
  manager.tradeOrders.set(ticker, orderId);

  updateOrderStatus(db, { orderId, status: "filled" });
  insertOrderEvent(db, { orderId, event: "filled", detail: { price: price.toString(), qty: qty.toString() }, ts: nowTs });
  addInbox(db, { kind: "order_executed", text: `Order ${orderId} filled for ${ticker}: ${qty} @ ${price}`, ts: nowTs });

  emitTradeEvent(manager, "trade.opened", `trade:${tradeId}`, {
    trade_id: tradeId,
    ticker,
    entry_order_id: orderId,
    entry_price: price.toNumber(),
    qty: qty.toNumber(),
    opened_ts: nowTs,
  });
  emitPositionChanged(manager, ticker, tradeId, "opened");
  emitPortfolioUpdated(manager, "trade.opened", ticker);
  return tradeId;
}

/** The open trade of a ticker, or `null`. */
export function getOpenTrade(db: OfficeDb, ticker: string): TradeRow | null {
  return db.get<TradeRow>(
    "SELECT * FROM trades WHERE ticker = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1", ticker.toUpperCase(),
  ) ?? null;
}
