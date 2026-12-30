/** A data cache on an in-memory database, with a clock the test moves and vendor answers the test writes. */
import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { createDataCache, type Feeds } from "../../src/data/cache.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";

/** A vendor function that fails the test if it is called. */
const unexpected = (name: string) => async () => {
  throw new Error(`Unexpected vendor request: ${name}`);
};

/** `feeds` is read at every request, so a test can change an answer half way. */
export function world(start = "2026-12-09T17:00:00Z", answers: Partial<Feeds> = {}, db = openOfficeDb(":memory:")) {
  const state = {
    now: new Date(start),
    settings: {} as Record<string, string>,
    feeds: { ...answers } as Partial<Feeds>,
  };
  const names: (keyof Feeds)[] = [
    "prices", "news", "fundamentals", "ratios", "ratings", "securities", "insider", "earnings",
    "macro_series", "econ_calendar", "sector_performance", "companies",
  ];
  const feeds = Object.fromEntries(names.map((name) => [name, (...args: never[]) => {
    const answer = (state.feeds[name] ?? unexpected(name)) as (...args: never[]) => Promise<unknown>;
    return answer(...args);
  }])) as unknown as Feeds;
  const cache = createDataCache({
    db,
    clock: () => state.now,
    account: () => ({ settings: state.settings, credentials: {} }),
    settings: () => officeSettingsSchema.parse({}),
    feeds,
  });
  /** Sets the fake current time. */
  const at = (iso: string) => {
    state.now = new Date(iso);
  };
  /** The number of rows in a table. */
  const count = (table: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;
  return { db, cache, state, at, count };
}

/** One daily (or intraday) bar. */
export const bar = (ts: string, c = 100, symbol = "AAPL", interval = "1d") =>
  ({ symbol, ts, interval, o: c, h: c + 1, l: c - 1, c, v: 1000, source: "openbb:yfinance" });
