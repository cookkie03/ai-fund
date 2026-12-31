/** What the agent tools read through: the `MarketData` interface over the data cache of one account. */
import type { OfficeSettings } from "../config/office-settings.ts";
import type { Env } from "../config/env.ts";
import type { DataRow, MarketData } from "../tools/market-data.ts";
import type { DataAccount } from "./account.ts";
import type { CacheKind, DataCache } from "./cache.ts";
import { storedTime } from "./price-window.ts";
import { summarizeStatements } from "./statement-summary.ts";

/** The vendor choices of the settings and the data keys of an account's environment. */
export function dataAccount(settings: OfficeSettings, env: Env): DataAccount {
  const vendors = Object.entries(settings.data.vendor).map(([kind, names]) => [`data.vendor.${kind}`, names]);
  return {
    settings: { ...Object.fromEntries(vendors), "data.sec_user_agent": settings.data.sec_user_agent },
    credentials: {
      fred_api_key: env.OPENBB_FRED_API_KEY, // the name stored vendor keys have in an account's environment
      ALPACA_API_KEY: env.ALPACA_API_KEY,
      ALPACA_SECRET_KEY: env.ALPACA_SECRET_KEY,
    },
  };
}

/** Market data for the tools. A vendor failure with nothing stored rejects: it is never "no data". */
export function createMarketData(cache: DataCache): MarketData {
  /** The cached rows of one kind. */
  const rows = async (kind: CacheKind, key: string | null = null): Promise<DataRow[]> => (await cache.get(kind, key)).rows;
  /** The cached price bars of a symbol. */
  const bars = async (symbol: string, interval: string) =>
    (await cache.get("prices_ohlcv", symbol.toUpperCase(), { interval })).rows as Awaited<ReturnType<MarketData["ohlcv"]>>;

  return {
    /** The latest daily price of a symbol; throws when there is none. */
    async quote(symbol) {
      const latest = (await bars(symbol, "1d")).at(-1);
      if (!latest) throw new Error(`no price data available for ${symbol.toUpperCase()}`);
      return {
        symbol: symbol.toUpperCase(),
        price: latest.c,
        close: latest.c,
        high: latest.h,
        low: latest.l,
        volume: latest.v,
        ts: latest.ts,
      };
    },
    /** The last `limit` price bars of a symbol (all of them when limit is 0). */
    async ohlcv(symbol, interval = "1d", limit = 100) {
      const all = await bars(symbol, interval);
      return limit > 0 ? all.slice(-limit) : all;
    },
    /** The latest news about a symbol, or about a theme. */
    async news({ symbol, theme, limit = 10 }) {
      return (await rows("news", symbol ? symbol.toUpperCase() : theme || "macro")).slice(0, limit);
    },
    ratings: (symbol) => rows("ratings", symbol.toUpperCase()),
    /** The latest insider trades of a symbol. */
    async insiders(symbol, limit = 20) {
      return (await rows("insider", symbol.toUpperCase())).slice(0, limit);
    },
    /** A summary of the company's financial statements. */
    async financials(symbol) {
      const ticker = symbol.toUpperCase();
      return summarizeStatements(ticker, await rows("fundamentals", ticker));
    },
    /** The financial ratios of a symbol, or a note saying there are none. */
    async ratios(symbol) {
      const ticker = symbol.toUpperCase();
      return (await rows("ratios", ticker))[0] ?? { symbol: ticker, missing: "no ratios available for this ticker" };
    },
    earningsDates: (symbol) => rows("earnings", symbol.toUpperCase()),
    macro: (seriesId) => rows("macro_series", seriesId),
    /** The next economic events, starting from now. */
    async econCalendar(limit = 20) {
      const now = cache.clock();
      const events = await rows("econ_calendar");
      return events.filter((event) => (storedTime(String(event.event_ts)) ?? now) >= now).slice(0, limit);
    },
    sectorPerf: () => rows("sector_performance"),
  };
}
