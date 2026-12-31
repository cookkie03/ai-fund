/** Portfolio performance from the database: equity window, benchmark, attribution and drawdown. */
import { computePerformance, periodStart, pySum, type Point, type TradeStat } from "../analysis/portfolio-metrics.ts";
import { tradePnl, tradeRMultiple } from "../analysis/trade-results.ts";
import { toIso } from "../clock.ts";
import type { Row } from "../storage/database.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { openPositions, UNKNOWN_SECTOR } from "./portfolio.ts";

/** The trades closed since a date (all closed trades when there is no date). */
function closedSince(db: OfficeDb, start: Date | null): Row[] {
  if (!start) return db.all("SELECT * FROM trades WHERE closed_ts IS NOT NULL");
  return db.all("SELECT * FROM trades WHERE closed_ts IS NOT NULL AND closed_ts >= ?", toIso(start));
}

/** Equity points of the window, led by the last one before it starts. */
function equityWindow(db: OfficeDb, start: Date | null): Point[] {
  const sql = "SELECT ts, equity FROM portfolio_snapshots";
  const rows = start
    ? [
      ...db.all(`${sql} WHERE ts <= ? ORDER BY ts DESC LIMIT 1`, toIso(start)),
      ...db.all(`${sql} WHERE ts > ? ORDER BY ts ASC`, toIso(start)),
    ]
    : db.all(`${sql} ORDER BY ts ASC`);
  return rows.map((row) => [row.ts, Number(row.equity)]);
}

/** The daily closing prices of a benchmark since a date. */
function benchmarkPoints(db: OfficeDb, ticker: string, start: Date | null): Point[] {
  const since = start ? toIso(start) : null;
  return db.all(
    "SELECT ts, c FROM prices_ohlcv WHERE symbol = ? AND interval = '1d' AND (? IS NULL OR ts >= ?) ORDER BY ts ASC",
    ticker.toUpperCase(), since, since,
  ).map((row) => [row.ts, Number(row.c)]);
}

/** The metrics of a period; an unknown period throws. */
export function performance(db: OfficeDb, now: Date, period: string, benchmark: string | null) {
  const start = periodStart(period, now);
  const points = equityWindow(db, start);
  const stats: TradeStat[] = [];
  for (const trade of closedSince(db, start)) {
    const pnl = tradePnl(trade);
    if (pnl !== null) stats.push({ pnl, rMultiple: tradeRMultiple(trade, pnl) });
  }
  const { observations, return_fraction, realized_pnl, ...rest } = computePerformance(points, stats, {
    benchmark: benchmark ? [benchmark.toUpperCase(), benchmarkPoints(db, benchmark, start)] : undefined,
  });
  return {
    period: period.toUpperCase(),
    from: points[0]?.[0] ?? (start ? toIso(start) : null),
    to: points.at(-1)?.[0] ?? toIso(now),
    observations,
    return_fraction,
    realized_pnl,
    unrealized_pnl: pySum(openPositions(db, now).map((position) => position.unrealized_pnl)),
    ...rest,
  };
}

/** Where the profit of a period comes from: by position, by sector and by the agent that proposed. */
export function attribution(db: OfficeDb, now: Date, period: string) {
  const start = periodStart(period, now);
  const base = equityWindow(db, start)[0]?.[1];
  const securities = db.all("SELECT symbol, sector FROM securities WHERE sector != ''");
  const sectors = new Map(securities.map((row) => [String(row.symbol).toUpperCase(), row.sector as string]));
  const byPosition = new Map<string, number>();
  const bySector = new Map<string, number>();
  const byAgent = new Map<string, { pnl: number; trades: number }>();
  /** Adds a profit or loss to the totals of its position, sector and agent. */
  const add = (ticker: string, sector: string, proposedBy: string | null, pnl: number) => {
    byPosition.set(ticker, (byPosition.get(ticker) ?? 0) + pnl);
    bySector.set(sector, (bySector.get(sector) ?? 0) + pnl);
    const agent = proposedBy || "unknown";
    const total = byAgent.get(agent) ?? { pnl: 0, trades: 0 };
    byAgent.set(agent, { pnl: total.pnl + pnl, trades: total.trades + 1 });
  };

  for (const trade of closedSince(db, start)) {
    const pnl = tradePnl(trade);
    if (pnl === null) continue;
    const ticker = String(trade.ticker).toUpperCase();
    add(ticker, sectors.get(ticker) ?? UNKNOWN_SECTOR, trade.proposed_by, pnl);
  }
  for (const position of openPositions(db, now)) {
    add(position.ticker, position.sector, position.proposed_by, position.unrealized_pnl);
  }

  /** The profit as a share of the base amount; null when the base is zero. */
  const fraction = (pnl: number) => (base ? pnl / base : null);
  /** The totals sorted from the biggest to the smallest. */
  const ranked = (totals: Map<string, number>) => [...totals].sort((a, b) => b[1] - a[1]);
  return {
    by_position: ranked(byPosition).map(([ticker, pnl]) => ({ ticker, pnl, contribution_fraction: fraction(pnl) })),
    by_sector: ranked(bySector).map(([sector, pnl]) => ({ sector, pnl, contribution_fraction: fraction(pnl) })),
    by_agent: [...byAgent]
      .sort((a, b) => b[1].pnl - a[1].pnl)
      .map(([agent, { pnl, trades }]) => ({ agent, pnl, contribution_fraction: fraction(pnl), trades })),
  };
}

/** Adds `drawdown_fraction` (equity over its highest value so far, minus 1) to each point. */
export function equityHistoryWithDrawdown<T extends { equity: number }>(rows: T[]) {
  let peak = 0;
  return rows.map((row) => {
    peak = Math.max(peak, Number(row.equity));
    return { ...row, drawdown_fraction: peak ? Number(row.equity) / peak - 1 : 0 };
  });
}
