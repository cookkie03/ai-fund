/** Portfolio numbers from the database: positions, prices, profit and loss, allocation and use of the limits. */
import { toIso } from "../clock.ts";
import type { RiskLimits } from "../execution/risk-limits.ts";
import { isHalted } from "../execution/system-halt.ts";
import { parseDraftJson } from "../execution/order-draft.ts";
import { logger } from "../log.ts";
import { pySum } from "../analysis/portfolio-metrics.ts";
import { roundHalfEven, tradePnl } from "../analysis/trade-results.ts";
import type { Row } from "../storage/database.ts";
import type { OfficeDb } from "../storage/office-db.ts";

const log = logger("runtime.portfolio");

export const UNKNOWN_SECTOR = "Unknown";
const NEAR_FRACTION = 0.8; // "near" above 80% of the threshold
const DAY_MS = 86_400_000;

export type Snapshot = { ts: string; equity: number; cash: number; positions: any[] };
export type Position = {
  ticker: string;
  side: "long";
  qty: number;
  avg_entry_price: number;
  current_price: number;
  market_value: number;
  weight: number;
  unrealized_pnl: number;
  unrealized_pnl_fraction: number;
  stop_price: number | null;
  target_price: number | null;
  open_risk: number | null;
  open_risk_fraction: number | null;
  sector: string;
  opened_ts: string | null;
  days_held: number | null;
  trade_id: number | null;
  proposed_by: string | null;
};

/** A stored timestamp as a date, or null when it is missing or unreadable. */
export function parseTs(ts: string | null | undefined): Date | null {
  if (!ts) return null;
  // Issue #178: a time without a zone is read as UTC (Python read it as the server's local time).
  const zoned = /(Z|[+-]\d\d:?\d\d)$/.test(ts) || !ts.includes("T") ? ts : `${ts}Z`;
  const date = new Date(zoned);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The newest portfolio snapshot, or null when there is none. */
export function latestSnapshot(db: OfficeDb): Snapshot | null {
  const row = db.get("SELECT * FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1");
  if (!row) return null;
  return {
    ts: row.ts,
    equity: Number(row.equity),
    cash: Number(row.cash),
    positions: JSON.parse(row.positions_json || "[]"),
  };
}

/** The sector of every known symbol. */
function sectorMap(db: OfficeDb): Map<string, string> {
  const rows = db.all<{ symbol: string; sector: string | null }>("SELECT symbol, sector FROM securities");
  return new Map(rows.flatMap((row) => (row.sector ? [[row.symbol.toUpperCase(), row.sector] as const] : [])));
}

/** One position of a snapshot, with the price and entry worked out when the broker did not give them. */
function snapshotPosition(position: any) {
  const symbol = String(position.symbol || "").toUpperCase();
  if (!symbol) return null;
  const qty = Number(("qty" in position ? position.qty : position.quantity) || 0);
  let price = position.current_price ?? null;
  if (price === null && position.market_value != null && qty) price = Number(position.market_value) / qty;
  let entry = position.avg_entry_price ?? null;
  if (entry === null && position.cost_basis && qty) entry = Number(position.cost_basis) / qty;
  return {
    symbol,
    qty,
    price: price === null ? null : Number(price),
    entry: entry === null ? null : Number(entry),
    stop: (position.stop_price ?? null) as number | null,
    target: (position.target_price ?? null) as number | null,
  };
}

/** The latest daily closing price of a symbol, or null. */
function lastClose(db: OfficeDb, symbol: string): number | null {
  const row = db.get<{ c: number }>(
    "SELECT c FROM prices_ohlcv WHERE symbol = ? AND interval = '1d' ORDER BY ts DESC LIMIT 1", symbol,
  );
  return row ? Number(row.c) : null;
}

/** The stop and target of an order's draft, null when missing or unreadable. */
function draftLevels(db: OfficeDb, orderId: number): [number | null, number | null] {
  const row = db.get<{ draft_json: string }>("SELECT draft_json FROM orders WHERE id = ?", orderId);
  if (!row) return [null, null];
  let draft;
  try {
    draft = parseDraftJson(row.draft_json);
  } catch (error) {
    log.warning(`Order ${orderId}: draft unreadable`, error);
    return [null, null];
  }
  return [draft.stop ? Number(draft.stop) : null, draft.take_profit ? Number(draft.take_profit) : null];
}

/** Current stop and target of a trade row: its columns, otherwise the order draft and the trade events. */
export function tradeLevels(db: OfficeDb, trade: Row): [number | null, number | null] {
  let stop: number | null = trade.stop_price ?? null;
  let target: number | null = trade.target_price ?? null;
  if (stop === null || target === null) {
    const [draftStop, draftTarget] = draftLevels(db, trade.entry_order_id);
    stop ??= draftStop;
    target ??= draftTarget;
    if (stop !== null) {
      for (const event of JSON.parse(trade.events_json || "[]")) {
        if (event.new_stop) stop = Number(event.new_stop);
        else if (event.stop && event.event === "trail_armed") stop = Number(event.stop);
      }
    }
  }
  return [stop === null ? null : Number(stop), target === null ? null : Number(target)];
}

/** True when a trade on this ticker was closed after the snapshot was taken. */
function closedAfter(db: OfficeDb, ticker: string, snapshotTs: string): boolean {
  const snapshot = parseTs(snapshotTs);
  const rows = db.all<{ closed_ts: string }>(
    "SELECT closed_ts FROM trades WHERE ticker = ? AND closed_ts IS NOT NULL", ticker,
  );
  return rows.some((row) => {
    const closed = parseTs(row.closed_ts);
    return closed !== null && snapshot !== null && closed > snapshot;
  });
}

/** Open positions: open trades joined with the latest portfolio snapshot prices. */
export function openPositions(db: OfficeDb, now: Date): Position[] {
  const snapshot = latestSnapshot(db);
  const equity = snapshot?.equity ?? 0;
  const held = new Map<string, NonNullable<ReturnType<typeof snapshotPosition>>>();
  for (const raw of snapshot?.positions ?? []) {
    const position = snapshotPosition(raw);
    if (position) held.set(position.symbol, position);
  }
  const sectors = sectorMap(db);

  /** One open position with its value, profit and risk. */
  const build = (
    ticker: string, qty: number, entry: number, price: number,
    stop: number | null, target: number | null, trade: Row | null,
  ): Position => {
    const value = qty * price;
    const openRisk = stop === null ? null : Math.max(price - stop, 0) * qty;
    const opened = parseTs(trade?.opened_ts);
    return {
      ticker,
      side: "long",
      qty,
      avg_entry_price: entry,
      current_price: price,
      market_value: value,
      weight: equity ? value / equity : 0,
      unrealized_pnl: (price - entry) * qty,
      unrealized_pnl_fraction: entry ? price / entry - 1 : 0,
      stop_price: stop,
      target_price: target,
      open_risk: openRisk,
      open_risk_fraction: openRisk !== null && equity ? openRisk / equity : null,
      sector: sectors.get(ticker) ?? UNKNOWN_SECTOR,
      opened_ts: trade?.opened_ts ?? null,
      days_held: opened ? Math.floor((now.getTime() - opened.getTime()) / DAY_MS) : null,
      trade_id: trade?.id ?? null,
      proposed_by: trade?.proposed_by ?? null,
    };
  };

  const seen = new Set<string>();
  const out: Position[] = [];
  for (const trade of db.all("SELECT * FROM trades WHERE closed_ts IS NULL ORDER BY opened_ts ASC, id ASC")) {
    const ticker = String(trade.ticker).toUpperCase();
    const remaining = Number(trade.qty) - Number(trade.closed_qty || 0);
    if (remaining <= 1e-9) continue;
    const price = held.get(ticker)?.price || lastClose(db, ticker) || Number(trade.entry_price);
    const [stop, target] = tradeLevels(db, trade);
    seen.add(ticker);
    out.push(build(ticker, remaining, Number(trade.entry_price), price, stop, target, trade));
  }
  for (const [ticker, position] of held) { // broker positions without a local trade (reconciled)
    if (seen.has(ticker) || position.qty <= 0) continue;
    if (closedAfter(db, ticker, snapshot!.ts)) continue; // the snapshot is older than the close
    const price = position.price ?? position.entry ?? 0;
    out.push(build(ticker, position.qty, position.entry || price, price, position.stop, position.target, null));
  }
  return out;
}

/** The price of a ticker as the portfolio shows it: the latest snapshot, else the last daily close. */
export function currentPrice(db: OfficeDb, ticker: string): number | null {
  const symbol = ticker.toUpperCase();
  for (const raw of latestSnapshot(db)?.positions ?? []) {
    const position = snapshotPosition(raw);
    if (position && position.symbol === symbol && position.price !== null) return position.price;
  }
  return lastClose(db, symbol);
}

/** Midnight UTC of the day of `now`, as stored text. */
function dayStartText(now: Date): string {
  return toIso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())));
}

/** Time and profit of each partial close of a trade. */
function partials(trade: Row): { ts: string; pnl: number }[] {
  return JSON.parse(trade.events_json || "[]")
    .filter((event: any) => event.event === "partial_exit")
    .map((event: any) => ({
      ts: event.ts || "",
      pnl: (Number(event.price) - Number(trade.entry_price)) * Number(event.qty),
    }));
}

/** Profit realized since UTC midnight: trades closed today (less earlier partials) plus today's partials. */
function realizedToday(db: OfficeDb, now: Date): number {
  const start = dayStartText(now);
  let total = 0;
  for (const trade of db.all("SELECT * FROM trades WHERE closed_ts >= ?", start)) {
    const earlier = partials(trade).filter((partial) => partial.ts < start);
    total += (tradePnl(trade) || 0) - pySum(earlier.map((partial) => partial.pnl));
  }
  for (const trade of db.all("SELECT * FROM trades WHERE closed_ts IS NULL AND closed_qty > 0")) {
    total += pySum(partials(trade).filter((partial) => partial.ts >= start).map((partial) => partial.pnl));
  }
  return total;
}

/** The headline figures of the account. */
export function portfolioSummary(db: OfficeDb, now: Date) {
  const snapshot = latestSnapshot(db);
  const positions = openPositions(db, now);
  const invested = pySum(positions.map((position) => position.market_value));
  const unrealized = pySum(positions.map((position) => position.unrealized_pnl));
  const shared = {
    invested,
    unrealized_pnl: unrealized,
    realized_pnl_today: realizedToday(db, now),
    positions_count: positions.length,
    halted: isHalted(db),
  };
  if (!snapshot) {
    return {
      ts: null, equity: 0, cash: 0, cash_reserve_fraction: 0, day_change: 0, day_change_fraction: 0,
      snapshot_age_s: null, ...shared,
    };
  }
  const start = dayStartText(now);
  const before = db.get<{ equity: number }>(
    "SELECT equity FROM portfolio_snapshots WHERE ts < ? ORDER BY ts DESC LIMIT 1", start,
  ) ?? db.get<{ equity: number }>(
    "SELECT equity FROM portfolio_snapshots WHERE ts >= ? ORDER BY ts ASC LIMIT 1", start,
  );
  const base = before ? Number(before.equity) : snapshot.equity;
  const change = snapshot.equity - base;
  const ts = parseTs(snapshot.ts);
  return {
    ts: snapshot.ts,
    equity: snapshot.equity,
    cash: snapshot.cash,
    cash_reserve_fraction: snapshot.equity ? snapshot.cash / snapshot.equity : 0,
    day_change: change,
    day_change_fraction: base ? change / base : 0,
    snapshot_age_s: ts ? Math.max((now.getTime() - ts.getTime()) / 1000, 0) : null,
    ...shared,
  };
}

/** Adds up `value` per sector, keeping the order in which the sectors appear. */
function bySector(positions: Position[], value: (position: Position) => number): [string, number][] {
  const totals = new Map<string, number>();
  for (const position of positions) totals.set(position.sector, (totals.get(position.sector) ?? 0) + value(position));
  return [...totals];
}

/** Weight of each sector and position, and the cash, next to the limit of each. */
export function allocation(db: OfficeDb, now: Date, limits: RiskLimits) {
  const snapshot = latestSnapshot(db);
  const equity = snapshot?.equity ?? 0;
  const cash = snapshot?.cash ?? 0;
  const positions = openPositions(db, now);
  return {
    by_sector: bySector(positions, (position) => position.market_value)
      .sort((a, b) => b[1] - a[1])
      .map(([sector, value]) => ({
        sector, value, weight: equity ? value / equity : 0, limit: limits.max_sector_fraction,
      })),
    by_position: [...positions]
      .sort((a, b) => b.market_value - a.market_value)
      .map((position) => ({
        ticker: position.ticker, value: position.market_value, weight: position.weight,
        limit: limits.max_position_fraction,
      })),
    cash: { value: cash, weight: equity ? cash / equity : 0, min_reserve: limits.min_cash_reserve_fraction },
  };
}

/** Whether a value is "ok", "near" or "breach" against its minimum or maximum limit. */
function limitStatus(current: number, threshold: number, minimum: boolean): "ok" | "near" | "breach" {
  if (minimum) {
    if (current < threshold) return "breach";
    return current > 0 && threshold / current > NEAR_FRACTION ? "near" : "ok";
  }
  if (current > threshold) return "breach";
  return threshold > 0 && current / threshold > NEAR_FRACTION ? "near" : "ok";
}

/** The first item with the highest `key`, or null. */
function highest<T>(items: T[], key: (item: T) => number): T | null {
  return items.reduce<T | null>((best, item) => (best === null || key(item) > key(best) ? item : best), null);
}

/** An amount with two decimals, as text. */
const money = (value: number) => roundHalfEven(value, 2).toFixed(2);

/** How much of each risk limit the open positions use now. */
export function limitsUsage(db: OfficeDb, now: Date, limits: RiskLimits) {
  const snapshot = latestSnapshot(db);
  const equity = snapshot?.equity ?? 0;
  const cash = snapshot?.cash ?? 0;
  const positions = openPositions(db, now);
  const usage: { limit: string; current: number; threshold: number; status: string; detail: string }[] = [];
  /** Adds one line to the report of how much of each limit is used. */
  const add = (name: keyof RiskLimits, current: number, minimum: boolean, detail: string) => {
    const threshold = Number(limits[name]);
    usage.push({ limit: name, current, threshold, status: limitStatus(current, threshold, minimum), detail });
  };

  const top = highest(positions, (position) => position.weight);
  add("max_position_fraction", top?.weight ?? 0, false,
    top ? `Largest position: ${top.ticker}` : "No open positions");
  const sector = highest(bySector(positions, (position) => position.weight), (entry) => entry[1]);
  add("max_sector_fraction", sector?.[1] ?? 0, false, sector ? `Largest sector: ${sector[0]}` : "No open positions");
  add("max_open_positions", positions.length, false, `${positions.length} open positions`);
  add("min_cash_reserve_fraction", equity ? cash / equity : 0, true, `Cash ${money(cash)} on equity ${money(equity)}`);
  const risky = positions.filter((position) => position.open_risk_fraction !== null);
  const riskiest = highest(risky, (position) => position.open_risk_fraction!);
  add("max_risk_per_trade_fraction", riskiest?.open_risk_fraction ?? 0, false,
    riskiest ? `Largest open risk: ${riskiest.ticker}` : "No stop set");

  let worst: { ratio: number; ticker: string } | null = null;
  for (const trade of db.all("SELECT * FROM trades WHERE closed_ts IS NULL")) {
    const stop = trade.initial_stop ?? trade.stop_price ?? null;
    const [, target] = tradeLevels(db, trade);
    if (stop === null || target === null || !(trade.entry_price > stop)) continue;
    const ratio = (target - trade.entry_price) / (trade.entry_price - stop);
    if (!worst || ratio < worst.ratio || (ratio === worst.ratio && trade.ticker < worst.ticker)) {
      worst = { ratio, ticker: trade.ticker };
    }
  }
  add("min_risk_reward_ratio", worst?.ratio ?? Number(limits.min_risk_reward_ratio), true,
    worst ? `Lowest R:R at entry: ${worst.ticker}` : "No trade with stop and target");
  return usage;
}
