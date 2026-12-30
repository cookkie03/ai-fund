/**
 * DB-first data cache: a kind of data is read from the office DB, and asked to the vendors only when it is
 * missing or old. When they fail, the stored rows are served marked `stale`; with nothing stored the call
 * rejects. Indicators are not stored: they are computed from the price bars.
 */
import { type Clock, systemClock, toIso } from "../clock.ts";
import { BAR_TIMEFRAMES, type BarTimeframe } from "../config/defaults.ts";
import { type OfficeSettings, officeSettingsSchema } from "../config/office-settings.ts";
import { errorText, logger } from "../log.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import type { DataRow } from "../tools/market-data.ts";
import { type DataAccount, secUserAgent } from "./account.ts";
import { clearPause, isRateLimited, pausedUntil, pauseError, recordRateLimit } from "./backoff.ts";
import { type CacheKind, ensureSchema, markStale, storePrices, upsert, where } from "./cache-writes.ts";
import { earningsCalendar, economicCalendar } from "./calendars.ts";
import type { NewsArticle, PriceBar } from "./contracts.ts";
import { insiderTrades, news, priceBars, ratings, ratios, sectorPerformance, security } from "./feeds.ts";
import { fundamentals } from "./fundamentals.ts";
import { type Company, issuerSiblings } from "./issuer-siblings.ts";
import { macroSeries } from "./macro.ts";
import { fetchStart, fullStart, lastDailyClose, storedTime, wasRestated } from "./price-window.ts";
import { symbolResolver } from "./symbols.ts";
import { VendorRefused, VendorUnavailable } from "./vendors/http.ts";
import { secCompanies } from "./vendors/sec.ts";

export type { CacheKind } from "./cache-writes.ts";

const log = logger("data.cache");

/** The vendor requests the cache makes; a test replaces some of them. */
export type Feeds = {
  prices: typeof priceBars;
  news: typeof news;
  fundamentals: (account: DataAccount, symbol: string) => Promise<unknown>;
  ratios: (account: DataAccount, symbol: string) => Promise<unknown>;
  ratings: (account: DataAccount, symbol: string) => Promise<unknown>;
  securities: (account: DataAccount, symbol: string) => Promise<unknown>;
  insider: (account: DataAccount, symbol: string) => Promise<unknown>;
  earnings: (account: DataAccount, symbols: string[]) => Promise<unknown>;
  macro_series: (account: DataAccount, seriesId?: string) => Promise<unknown>;
  econ_calendar: (account: DataAccount) => Promise<unknown>;
  sector_performance: (account: DataAccount) => Promise<unknown>;
  companies: (userAgent: string) => Promise<Company[]>;
};

/** A series outside the basket (an FX rate, the computed spread) has no request of its own. */
async function basketSeries(account: DataAccount, seriesId?: string): Promise<unknown> {
  try {
    return await macroSeries(account, seriesId);
  } catch (error) {
    if (errorText(error).startsWith("Unknown macro series")) return [];
    throw error;
  }
}

const defaultFeeds: Feeds = {
  prices: priceBars,
  news,
  fundamentals,
  ratios,
  ratings,
  securities: security,
  insider: insiderTrades,
  earnings: earningsCalendar,
  macro_series: basketSeries,
  econ_calendar: (account) => economicCalendar(account),
  sector_performance: sectorPerformance,
  companies: secCompanies,
};

const DAY = 86_400_000;
const DEFAULT_TTLS: Record<CacheKind, number> = {
  prices_ohlcv: DAY, // and until the next 16:00 New York; intraday bars last one bar
  news: DAY,
  econ_calendar: DAY,
  fundamentals: 7 * DAY,
  ratings: 7 * DAY,
  ratios: 7 * DAY,
  earnings: DAY,
  insider: DAY,
  sector_performance: DAY,
  securities: 30 * DAY,
  macro_series: 30 * DAY, // or by the frequency of the series
};
const SERIES_TTL_DAYS: Record<string, number> = {
  GDP: 90, GDPC1: 90, CPI: 30, CPIAUCSL: 30, CORE_CPI: 30, UNRATE: 30, PAYEMS: 30, FEDFUNDS: 30, PPI: 30,
  DGS3M: 1, DGS10: 1, DGS2: 1, DGS30: 1, T10Y2Y: 1, ICSA: 7,
  FX_EURUSD: 1, FX_GBPUSD: 1, FX_USDJPY: 1, FX_USDCHF: 1, FX_USDCAD: 1, FX_AUDUSD: 1,
};
const ORDER_BY: Record<CacheKind, string> = {
  prices_ohlcv: "ORDER BY ts ASC",
  macro_series: "ORDER BY ts ASC",
  econ_calendar: "ORDER BY event_ts ASC",
  news: "ORDER BY published_at DESC",
  earnings: "ORDER BY date DESC",
  insider: "ORDER BY transaction_date DESC",
  securities: "",
  fundamentals: "ORDER BY id DESC",
  ratios: "ORDER BY id DESC",
  ratings: "ORDER BY id DESC",
  sector_performance: "ORDER BY id DESC",
};
// An empty answer is normal here: no news this week, no earnings in the next two.
const MAY_BE_EMPTY: CacheKind[] = ["news", "earnings"];
/** History asked when nobody says from when: a week of news is what an agent reads at most. */
export const NEWS_WINDOW_MS = 7 * DAY;
// A refused key is tried again after this even if no setting changed: the vendor may have restored it.
const REFUSED_PAUSE_MS = 3_600_000;

/** The rows of one kind and key; `error` says why they are old when a refresh just failed. */
export type CachedData = {
  rows: DataRow[];
  stale: boolean;
  source: string;
  fetched_at: string;
  error: unknown;
};

export type CacheOptions = {
  db: OfficeDb;
  /** Vendor choices and keys, read before every request so that a change is used at once. */
  account: () => DataAccount;
  clock?: Clock;
  settings?: () => Pick<OfficeSettings, "schedule" | "market">;
  feeds?: Partial<Feeds>;
};

export type DataCache = ReturnType<typeof createDataCache>;

/** True when the vendor answered with nothing, also as `{ source, data: {} }`. */
function isEmpty(answer: unknown): boolean {
  if (!answer) return true;
  if (Array.isArray(answer)) return answer.length === 0;
  const { data } = answer as { data?: object };
  return Object.keys(answer).length === 0 || (data !== undefined && Object.keys(data).length === 0);
}

/** The cache of one account. */
export function createDataCache(options: CacheOptions) {
  const { db, clock = systemClock } = options;
  const settings = options.settings ?? (() => officeSettingsSchema.parse({}));
  const feeds: Feeds = { ...defaultFeeds, ...options.feeds };
  const spellings = symbolResolver(db, clock);
  /** The account to read data for, together with the learned symbol spellings. */
  const account = (): DataAccount => ({ ...options.account(), spellings });
  const inFlight = new Map<string, Promise<CachedData>>();
  const refusals = new Map<CacheKind, { error: VendorRefused; account: string; until: number }>();
  const schemaAdded = ensureSchema(db);

  /** A vendor request, unless that kind is paused or was refused with the same settings and keys. */
  async function ask<T>(kind: CacheKind, request: (from: DataAccount) => Promise<T>): Promise<T> {
    const from = account();
    const identity = JSON.stringify([from.settings, from.credentials]);
    const now = clock();
    const refusal = refusals.get(kind);
    if (refusal && refusal.account === identity && now.getTime() < refusal.until) throw refusal.error;
    const paused = pausedUntil(db, kind, now);
    if (paused) {
      const reason = `${kind}: the vendor is paused until ${toIso(paused)} after: ${pauseError(db, kind)}`;
      throw new VendorUnavailable(reason, paused.getTime() - now.getTime());
    }
    try {
      const answer = await request(from);
      refusals.delete(kind);
      clearPause(db, kind);
      return answer;
    } catch (error) {
      if (error instanceof VendorRefused) {
        refusals.set(kind, { error, account: identity, until: now.getTime() + REFUSED_PAUSE_MS });
      } else if (isRateLimited(error)) recordRateLimit(db, kind, error, clock());
      throw error;
    }
  }

  /** News about the symbols and about the other share classes of their issuers, tagged with both. */
  async function newsWithSiblings(symbols: string[], start: Date, end: Date): Promise<NewsArticle[]> {
    const canonical = [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()).filter(Boolean))];
    const alias = new Map<string, string>();
    for (const symbol of canonical) {
      /** The SEC list of listed companies. */
      const companies = () => feeds.companies(secUserAgent(account()));
      for (const sibling of await issuerSiblings(db, symbol, companies, clock)) {
        if (!alias.has(sibling)) alias.set(sibling, symbol);
      }
    }
    const asked = [...new Set([...canonical, ...alias.keys()])];
    const articles = await ask("news", (from) => feeds.news(from, asked, start, end));
    return articles.map((article) => {
      const own = article.symbols.flatMap((tag) => alias.get(tag) ?? []);
      return { ...article, symbols: [...new Set([...article.symbols, ...own])] };
    });
  }

  /** The cached rows of one kind and key, with their JSON columns decoded. */
  function read(kind: CacheKind, key: string | null, interval?: string): DataRow[] {
    const [filter, params] = where(kind, key, interval);
    return db.all(`SELECT * FROM ${kind} ${filter} ${ORDER_BY[kind]}`, ...params).map((row) => {
      for (const [column, name] of [["data_json", "data"], ["perf_json", "perf"]] as const) {
        if (!row[column]) continue;
        try {
          row[name] = JSON.parse(row[column]);
        } catch (error) {
          log.warning(`Cached ${kind} ${key} has an unreadable ${column}: ${errorText(error)}`);
        }
      }
      return row;
    });
  }

  /** True when the cached rows are missing or too old and must be fetched again. */
  function isExpired(kind: CacheKind, key: string | null, rows: DataRow[], interval?: string): boolean {
    // Text order is time order: every `fetched_at` is written by `toIso`.
    const newest = rows.map((row) => String(row.fetched_at ?? "")).sort().at(-1);
    const latest = storedTime(newest ?? "");
    if (!latest) return true;
    const now = clock();
    const age = now.getTime() - latest.getTime();
    if (interval !== undefined) {
      const bar = BAR_TIMEFRAMES[interval as BarTimeframe];
      if (!bar) throw new Error(`Unsupported bar interval: ${interval}`);
      if (bar < DAY) return age >= bar; // intraday: a new bar has closed since the last fetch
      if (latest < lastDailyClose(now)) return true;
    }
    const series = kind === "macro_series" && key !== null ? SERIES_TTL_DAYS[key] : undefined;
    return age >= (series ? series * DAY : DEFAULT_TTLS[kind]);
  }

  /** Builds the answer of a cache read: the rows marked fresh or stale, with their source and fetch time. */
  function result(rows: DataRow[], stale: boolean, error: unknown = null): CachedData {
    const marked = rows.map((row) => ({ ...row, stale }));
    // Rows of one kind can come from different fetches: report the latest one.
    let newest: DataRow = marked[0] ?? {};
    for (const row of marked) {
      if (String((row as DataRow).fetched_at ?? "") > String(newest.fetched_at ?? "")) newest = row;
    }
    const source = String(newest.source ?? "");
    return { rows: marked, stale, source, fetched_at: String(newest.fetched_at ?? ""), error };
  }

  /**
   * Asks only for the bars after the stored ones and merges them. When the vendor restated closed bars
   * (stock split) the history is on another scale: the whole window is fetched again and replaces it.
   */
  async function refreshPrices(symbol: string, stored: DataRow[], interval: string): Promise<void> {
    const now = clock();
    const known = stored as unknown as PriceBar[];
    /** The price bars from a date on; throws when the vendor returns none for a ticker we already have. */
    const barsFrom = async (start: Date) => {
      const bars = await ask("prices_ohlcv", (from) => feeds.prices(from, symbol, start, now, interval));
      // With nothing stored it is an answer: the vendor has no such ticker.
      if (!bars.length && known.length) throw new Error(`The vendor returned no ${interval} bars for ${symbol}`);
      return bars;
    };
    let bars = await barsFrom(fetchStart(known, interval, now));
    const restated = wasRestated(known, bars);
    if (restated) {
      log.info(`${symbol} ${interval} bars were restated by the vendor: fetching the full history`);
      bars = await barsFrom(fullStart(interval, now));
    }
    if (bars.length) storePrices(db, bars, restated, toIso(clock()));
  }

  /** Asks the vendors for one kind of data, with the arguments that kind needs. */
  function request(kind: Exclude<CacheKind, "prices_ohlcv" | "news">, key: string | null): Promise<unknown> {
    return ask(kind, (from) => {
      if (kind === "econ_calendar" || kind === "sector_performance") return feeds[kind](from);
      if (kind === "macro_series") return feeds.macro_series(from, key ?? undefined);
      if (kind === "earnings") return feeds.earnings(from, key ? [key] : []);
      return feeds[kind](from, key ?? "");
    });
  }

  /** Fetches one entry again and saves it; on failure gives back the old rows marked stale. */
  async function refreshOne(
    kind: CacheKind, key: string | null, cached: DataRow[], interval?: string,
  ): Promise<CachedData> {
    try {
      if (kind === "prices_ohlcv") {
        await refreshPrices(key!, cached, interval!);
      } else {
        const answer = kind === "news"
          ? await newsWithSiblings([key ?? ""], new Date(clock().getTime() - NEWS_WINDOW_MS), clock())
          : await request(kind, key);
        if (isEmpty(answer)) {
          if (cached.length && !MAY_BE_EMPTY.includes(kind)) {
            throw new Error(`The vendor returned no ${kind} for ${key ?? "the market"}`);
          }
          return result(cached, false);
        }
        upsert(db, kind, key, answer, toIso(clock()));
      }
      return result(read(kind, key, interval), false);
    } catch (error) {
      if (!cached.length) throw error;
      log.warning(`Refreshing ${kind} ${key} failed (${errorText(error)}): serving cached data marked stale`);
      markStale(db, kind, key, interval);
      return result(read(kind, key, interval), true, error);
    }
  }

  /**
   * The data of a kind for a key (a ticker, a series, or nothing for market-wide kinds). `force` asks the
   * vendor even when the stored rows are fresh. `interval` is the bar size of prices, default `1d`.
   * For example `get("prices_ohlcv", "AAPL", { interval: "1h" })`.
   */
  async function get(
    kind: CacheKind, key: string | null = null, { force = false, interval: asked }: { force?: boolean; interval?: string } = {},
  ): Promise<CachedData> {
    const interval = kind === "prices_ohlcv" ? (asked ?? "1d") : undefined;
    if (interval !== undefined && !key) throw new Error("Price bars need a symbol");
    const cached = read(kind, key, interval);
    const expired = force || !cached.length || isExpired(kind, key, cached, interval);
    const flagged = cached.some((row) => row.stale);
    if (!expired && !flagged) return result(cached, false);
    const id = `${kind}|${key}|${interval}`;
    let running = inFlight.get(id);
    if (!running) {
      running = refreshOne(kind, key, cached, interval).finally(() => inFlight.delete(id));
      inFlight.set(id, running);
    }
    return running;
  }

  return { db, clock, settings, account, schemaAdded, get, fetchNews: newsWithSiblings };
}
