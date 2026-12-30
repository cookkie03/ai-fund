/** Data extractors: what each data kind holds, when it is due again and why it is paused. */
import { toIso } from "../../clock.ts";
import { orderFor } from "../../data/account.ts";
import { lastErrors, lastFetch, nextDue } from "../../data/adaptive.ts";
import { pauseError, pausedUntil } from "../../data/backoff.ts";
import type { CacheKind } from "../../data/cache-writes.ts";
import { dataAccount } from "../../data/market-data.ts";
import { discoverTickers, MARKET_KINDS } from "../../data/refresh.ts";
import type { DataKind } from "../../data/routes.ts";
import type { ReadContext } from "../types.ts";
import { runningSettings } from "./settings.ts";

// Each kind is also the name of its table; the value is the vendor choice it follows.
const ROUTES: Record<CacheKind, DataKind> = {
  prices_ohlcv: "prices", news: "news", fundamentals: "fundamentals", ratios: "ratios", ratings: "ratings",
  securities: "securities", earnings: "earnings_calendar", insider: "insider", macro_series: "macro_series",
  sector_performance: "sector_performance", econ_calendar: "macro_calendar",
};

/** One row per data kind, for the "Extractors" table of the Settings page. */
export function extractors(context: ReadContext) {
  const { db } = context;
  const now = context.clock();
  const settings = runningSettings(context);
  const hours = settings.schedule;
  const account = dataAccount(settings, context.env);
  const tickers = discoverTickers(db);
  const errors = lastErrors(db);
  return Object.entries(ROUTES).map(([name, route]) => {
    const kind = name as CacheKind;
    const found = db.get(`SELECT COUNT(*) AS cnt, MAX(fetched_at) AS last_ts FROM ${kind} WHERE stale = 0`)!;
    const market = MARKET_KINDS.includes(kind);
    const dues = (market ? [null] : tickers).map((ticker) => nextDue(db, kind, ticker, now, { hours }).getTime());
    const paused = pausedUntil(db, kind, now);
    return {
      kind,
      vendor: orderFor(account, route).join(", "),
      last_fetch: (found.last_ts as string | null) || null, // securities without a fetch time hold ""
      next_due: dues.length ? toIso(new Date(Math.min(...dues))) : null,
      rows: Number(found.cnt),
      paused_until: paused ? toIso(paused) : null,
      last_error: paused ? pauseError(db, kind) : errors[kind] ?? null,
      tickers: market ? null : tickers.length,
      missing: market ? [] : tickers.filter((ticker) => lastFetch(db, kind, ticker) === null),
    };
  });
}
