/** Invented market data: the same price for the same instant on every run, and no vendor is asked. */
import type { Feeds } from "../src/data/cache.ts";
import type { PriceBar } from "../src/data/contracts.ts";

/** Ticker: usual price, company name and sector. Any other ticker has no data, as at a real vendor. */
export const COMPANIES: Record<string, [price: number, name: string, sector: string]> = {
  AAPL: [229, "Apple", "Technology"],
  NVDA: [181, "Nvidia", "Technology"],
  MSFT: [471, "Microsoft", "Technology"],
  AMD: [157, "AMD", "Technology"],
  GOOGL: [284, "Alphabet", "Technology"],
  META: [618, "Meta", "Technology"],
  AMZN: [226, "Amazon", "Consumer Discretionary"],
  TSLA: [342, "Tesla", "Consumer Discretionary"],
  JPM: [246, "JPMorgan", "Financials"],
  XOM: [117, "Exxon Mobil", "Energy"],
  LLY: [812, "Eli Lilly", "Health Care"],
  SPY: [600, "S&P 500 fund", "Fund"],
  TLT: [92, "Treasury bond fund", "Fund"],
};

const DAY = 86_400_000;
const OPEN = 13.5 * 3_600_000; // 13:30 UTC
const CLOSE = 20 * 3_600_000;
const MINUTES: Record<string, number> = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240 };

/** The price of a ticker at an instant: a few waves around its usual price; 0 for an unknown ticker. */
export function priceAt(symbol: string, time: number): number {
  const usual = COMPANIES[symbol]?.[0] ?? 0;
  const day = time / DAY;
  const seed = [...symbol].reduce((sum, letter) => sum + letter.charCodeAt(0), 0);
  const wave = 0.06 * Math.sin(day / 23 + seed) + 0.025 * Math.sin(day / 3.1 + 2 * seed) +
    0.008 * Math.sin(day * 9 + seed) + 0.004 * Math.sin(day * 61 + seed);
  return Math.round(usual * Math.exp(wave) * 100) / 100;
}

/** One bar between two instants. */
function bar(symbol: string, interval: string, ts: number, from: number, to: number): PriceBar {
  const o = priceAt(symbol, from);
  const c = priceAt(symbol, to);
  return {
    symbol, interval, source: "synthetic",
    ts: new Date(ts).toISOString().replace(".000Z", "Z"),
    o, c,
    h: Math.round(Math.max(o, c) * 100.6) / 100,
    l: Math.round(Math.min(o, c) * 99.4) / 100,
    v: 1_000_000 + Math.round(Math.abs(Math.sin(from / 3_600_000)) * 500_000),
  };
}

/** The bars of the weekday sessions from `start` to `end`: one a day, or one every few minutes. */
export function bars(symbol: string, start: Date, end: Date, interval: string): PriceBar[] {
  if (!COMPANIES[symbol]) return [];
  const step = (MINUTES[interval] ?? 0) * 60_000;
  const found: PriceBar[] = [];
  for (let day = Math.floor(start.getTime() / DAY) * DAY; day <= end.getTime(); day += DAY) {
    const weekday = new Date(day).getUTCDay();
    if (weekday === 0 || weekday === 6 || day + OPEN >= end.getTime()) continue;
    const close = Math.min(day + CLOSE, end.getTime());
    if (!step) {
      found.push(bar(symbol, interval, day, day + OPEN, close));
      continue;
    }
    for (let from = day + OPEN; from < close; from += step) {
      found.push(bar(symbol, interval, from, from, Math.min(from + step, close)));
    }
  }
  return found;
}

/** A feed without data. */
const nothing = async () => [];

/** Every request of the data cache: prices and company names are invented, the rest is empty. */
export const syntheticFeeds: Feeds = {
  prices: async (_account, symbol, start, end, interval = "1d") => bars(symbol, start, end, interval),
  securities: async (_account, symbol) => {
    const company = COMPANIES[symbol];
    return company ? { symbol, name: company[1], sector: company[2], industry: "", source: "synthetic" } : null;
  },
  news: nothing,
  fundamentals: nothing,
  ratios: nothing,
  ratings: nothing,
  insider: nothing,
  earnings: nothing,
  macro_series: nothing,
  econ_calendar: nothing,
  sector_performance: nothing,
  companies: nothing,
};
