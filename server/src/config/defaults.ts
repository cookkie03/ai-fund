/** Built-in constants used when neither the cockpit settings nor the environment provide a value. */

// The server binds every interface in the container; local clients reach it on loopback.
export const DEFAULT_API_HOST = "0.0.0.0";
export const DEFAULT_API_PORT = 8765;
export const DEFAULT_RUNTIME_URL = `http://127.0.0.1:${DEFAULT_API_PORT}`;

const MINUTE = 60_000;

/** Price bar sizes, shortest first, with how long one bar lasts in milliseconds. */
export const BAR_TIMEFRAMES = {
  "1m": MINUTE,
  "5m": 5 * MINUTE,
  "15m": 15 * MINUTE,
  "30m": 30 * MINUTE,
  "1h": 60 * MINUTE,
  "1d": 24 * 60 * MINUTE,
  "1w": 7 * 24 * 60 * MINUTE,
} as const;
export type BarTimeframe = keyof typeof BAR_TIMEFRAMES;

/** Data vendor per data kind (settings key `data.vendor.<kind>`) when the settings do not name one. */
export const DEFAULT_DATA_VENDORS = {
  prices: "yfinance",
  fundamentals: "sec",
  news: "alpaca",
  macro_calendar: "nasdaq,fred,bea,federal_reserve",
  earnings_calendar: "nasdaq",
  macro_series: "fred",
  fx: "yfinance",
  insider: "sec",
  ratios: "yfinance",
  ratings: "yfinance",
  securities: "yfinance",
  sector_performance: "yfinance",
} as const;

/** Longest wait for one data call, in seconds. */
export const DEFAULT_OPENBB_CALL_TIMEOUT_S = 60;
