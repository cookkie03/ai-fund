/** Refresh of watchlist and portfolio data, and when the next one is due. */
import { BAR_TIMEFRAMES } from "../config/defaults.ts";
import { errorText, logger } from "../log.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { latestPortfolioSnapshot } from "../storage/office/versions.ts";
import { listWatchlist } from "../storage/office/tickers.ts";
import { markAttempt, nextDue, recordErrors, type Schedule } from "./adaptive.ts";
import type { CacheKind, DataCache } from "./cache.ts";

const log = logger("data.refresh");

export const TICKER_KINDS: CacheKind[] = [
  "prices_ohlcv", "news", "fundamentals", "ratings", "ratios", "earnings", "insider", "securities",
];
export const MARKET_KINDS: CacheKind[] = ["econ_calendar", "sector_performance", "macro_series"];
// News has its own job: refreshing it here too would fetch it twice.
export const SCHEDULED_KINDS: CacheKind[] = [...TICKER_KINDS, ...MARKET_KINDS].filter((kind) => kind !== "news");

/** Watchlist plus portfolio tickers known to the office DB. */
export function discoverTickers(db: OfficeDb): string[] {
  const tickers = new Set(listWatchlist(db).map((row) => (row.ticker ?? "").trim().toUpperCase()));
  const positions = latestPortfolioSnapshot(db)?.positions_json;
  if (positions) {
    try {
      for (const position of JSON.parse(positions)) {
        tickers.add(String(position?.ticker || position?.symbol || "").trim().toUpperCase());
      }
    } catch (error) {
      log.warning(`Positions unreadable while listing tickers to refresh: ${errorText(error)}`);
    }
  }
  tickers.delete("");
  return [...tickers].sort();
}

/** How the settings time the refreshes: prices at least once a day, also when the chosen bar lasts a week. */
function scheduleOf(cache: DataCache): Schedule {
  const { schedule, market } = cache.settings();
  return { hours: schedule, barInterval: Math.min(BAR_TIMEFRAMES[market.bar_timeframe], BAR_TIMEFRAMES["1d"]) };
}

/** When the next scheduled extraction is due, or `null` when there is nothing to extract. */
export function earliestDue(cache: DataCache): Date | null {
  const now = cache.clock();
  const schedule = scheduleOf(cache);
  const perTicker = TICKER_KINDS.filter((kind) => SCHEDULED_KINDS.includes(kind));
  const dues = [
    ...discoverTickers(cache.db).flatMap((ticker) =>
      perTicker.map((kind) => nextDue(cache.db, kind, ticker, now, schedule).getTime())),
    ...MARKET_KINDS.map((kind) => nextDue(cache.db, kind, null, now, schedule).getTime()),
  ];
  return dues.length ? new Date(Math.min(...dues)) : null;
}

export type RefreshOptions = {
  tickers?: string[];
  kinds?: string[] | null;
  /** Fetch also what is fresh or not yet due. */
  force?: boolean;
  /** The refresh job: only what the adaptive timetable says is due, instead of each kind's TTL. */
  adaptive?: boolean;
  /** Once aborted, what has not been asked yet is skipped. */
  signal?: AbortSignal;
};

export type RefreshReport = {
  tickers: string[];
  refreshed: number;
  stale: number;
  skipped: number;
  not_due: number;
  errors: { ticker: string | null; kind: CacheKind; error: string }[];
  results: Record<string, Record<string, string>>;
};

/** Fetches the data of the followed tickers and of the market; one failure does not stop the others. */
export async function refresh(cache: DataCache, options: RefreshOptions = {}): Promise<RefreshReport> {
  const { kinds, force = false, adaptive = false } = options;
  const tickers = options.tickers
    ? [...new Set(options.tickers.map((ticker) => ticker.trim().toUpperCase()).filter(Boolean))].sort()
    : discoverTickers(cache.db);
  const report: RefreshReport = {
    tickers, refreshed: 0, stale: 0, skipped: 0, not_due: 0, errors: [], results: {},
  };
  const lastError: Record<string, string | null> = {};
  const schedule = scheduleOf(cache);
  /** True when this kind of data was asked to be refreshed. */
  const wanted = (kind: CacheKind) => !kinds || kinds.includes(kind);

  /** Refreshes one kind of data for one ticker and counts the outcome in the report. */
  async function one(kind: CacheKind, ticker: string | null): Promise<string> {
    if (options.signal?.aborted) {
      report.skipped += 1;
      return "skipped";
    }
    const now = cache.clock();
    if (adaptive && !force && nextDue(cache.db, kind, ticker, now, schedule) > now) {
      report.not_due += 1;
      return "not_due";
    }
    if (adaptive) markAttempt(cache.db, kind, ticker, now);
    try {
      const data = await cache.get(kind, ticker, { force: force || adaptive });
      if (data.stale) {
        report.stale += 1;
        lastError[kind] = ticker ? `${ticker}: ${errorText(data.error)}` : errorText(data.error);
        return "stale";
      }
      report.refreshed += 1;
      lastError[kind] ??= null;
      return "ok";
    } catch (error) {
      report.errors.push({ ticker, kind, error: errorText(error) });
      lastError[kind] = ticker ? `${ticker}: ${errorText(error)}` : errorText(error);
      return `error: ${errorText(error)}`;
    }
  }

  for (const ticker of tickers) {
    const results: Record<string, string> = (report.results[ticker] = {});
    for (const kind of TICKER_KINDS.filter(wanted)) results[kind] = await one(kind, ticker);
  }
  for (const kind of MARKET_KINDS.filter(wanted)) await one(kind, null);
  if (adaptive) recordErrors(cache.db, lastError, cache.clock());
  return report;
}
