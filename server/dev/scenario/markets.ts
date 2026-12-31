/** Watchlist, chart drawings, news with its sources and the calendar. */
import {
  addNewsSource, insertCalendarEvent, insertNews, logNewsUsage, updateNewsSourceStatus,
} from "../../src/storage/office/news.ts";
import { addToWatchlist } from "../../src/tools/watchlist.ts";
import { COMPANIES } from "../market.ts";
import type { Seed } from "./index.ts";

const WATCHED = [
  ["AAPL", "Breakout above the October highs: watching for an entry.", "technical_analyst"],
  ["NVDA", "Order draft ready, awaiting approval.", "portfolio_manager"],
  ["MSFT", "Earnings next month: follow the cloud guidance.", "cockpit"],
  ["AMD", "Momentum down after the rejection; review the support.", "market_analyst"],
  ["LLY", "Open position, trailing stop active.", "portfolio_manager"],
  ["XOM", "Energy cover if crude drops.", "cockpit"],
  ["JPM", "Financial sector near its limit.", "risk_analyst"],
] as const;

// ticker, author, drawing kind, text, then the points as [hours ago, price factor]
const DRAWINGS: [string, string, string, string, [number, number][]][] = [
  ["AAPL", "technical_analyst", "horizontal-line", "October resistance", [[600, 1.04]]],
  ["AAPL", "technical_analyst", "horizontal-line", "Support", [[360, 0.96]]],
  ["AAPL", "technical_analyst", "trend-line", "Uptrend", [[500, 0.95], [120, 0.98]]],
  ["AAPL", "cockpit", "trend-line", "Upper channel", [[420, 1.03], [70, 1.04]]],
  ["AAPL", "risk_analyst", "horizontal-line", "Invalidation", [[180, 0.93]]],
  ["NVDA", "technical_analyst", "horizontal-line", "Recent high", [[360, 1.03]]],
  ["NVDA", "cockpit", "rectangle", "Accumulation zone", [[270, 0.99], [48, 0.96]]],
];

// provider, name, address, enabled, status, last error. Only Alpaca is read: the others stay as written here.
const SOURCES: [string, string, string | null, boolean, string, string | null][] = [
  ["alpaca", "Alpaca News", null, true, "ok", null],
  ["rss", "Markets wire", "https://news.invalid/markets.xml", false, "ok", null],
  ["rss", "Broken feed", "https://news.invalid/broken.xml", false, "error", "Timeout connecting to the feed"],
  ["openbb", "Old provider", null, false, "unavailable", "No API key configured"],
];

// kind, days from now, title, ticker, importance, actual, forecast, previous
const CALENDAR: ["macro" | "earnings", number, string, string | null, "high" | "medium", ...(number | null)[]][] = [
  ["macro", -2, "US Non-Farm Payrolls", null, "high", 225, 200, 180],
  ["macro", -1, "ECB Rate Decision", null, "high", 3.25, 3.25, 3.5],
  ["macro", 1, "US CPI Inflation MoM", null, "high", null, 0.3, 0.2],
  ["macro", 3, "Retail Sales", null, "medium", null, 0.4, 0.1],
  ["earnings", -1, "Earnings: JPM", "JPM", "high", 4.4, 4.1, 3.9],
  ["earnings", 20, "Earnings: AAPL", "AAPL", "high", null, 1.65, 1.5],
  ["earnings", 24, "Earnings: MSFT", "MSFT", "high", null, 2.95, 2.8],
];

const THEMES = ["technology", "semiconductors", "macro", "earnings", "energy"];

/** Writes what the Markets and News pages show. */
export function seedMarkets({ db, at, date, price }: Seed): void {
  for (const [symbol, [, name, sector]] of Object.entries(COMPANIES)) {
    db.run("INSERT INTO securities (symbol, name, sector) VALUES (?, ?, ?)", symbol, name, sector);
  }
  for (const [ticker, reason, actor] of WATCHED) addToWatchlist(db, { ticker, reason, actor, addedTs: at(600) });

  DRAWINGS.forEach(([ticker, author, type, text, points], index) => {
    const drawing = {
      type, text,
      points: points.map(([hours, factor]) => ({
        time: Math.floor(date(hours * 60).getTime() / 1000),
        price: price(ticker, hours * 60, factor),
      })),
    };
    db.run(
      "INSERT INTO chart_annotations (id, ticker, timeframe, drawing_json, author, status, created_at, updated_at) " +
        "VALUES (?, ?, '1h', ?, ?, 'active', ?, ?)",
      `seed-${index}`, ticker, JSON.stringify(drawing), author, at(300 - index), at(300 - index),
    );
  });

  const sources = SOURCES.map(([provider, name, url, enabled, status, lastError]) => {
    const sourceId = addNewsSource(db, { provider, name, url, enabled: enabled ? 1 : 0 });
    updateNewsSourceStatus(db, { sourceId, status, lastError, lastFetchTs: at(20) });
    return { sourceId, name, provider };
  });
  const tickers = Object.keys(COMPANIES).filter((symbol) => COMPANIES[symbol]![2] !== "Fund");
  for (let index = 0; index < 60; index++) {
    const ticker = tickers[index % tickers.length]!;
    const theme = THEMES[index % THEMES.length]!;
    const { sourceId, name, provider } = sources[index % 2]!;
    const newsId = insertNews(db, {
      headline: `${ticker}: ${theme} update ${index + 1}`,
      summary: `What moved ${ticker} and its sector.`,
      fullText: `Full text of news item ${index + 1} about ${ticker}.`,
      url: `https://news.invalid/${index + 1}`,
      sourceId, source: name, provider,
      publishedTs: at(index * 120), tickers: [ticker], themes: [theme], hasFullText: 1,
    });
    const used = { newsId, topic: ticker, ts: at(index * 60), cycleId: 1 };
    if (index < 30) logNewsUsage(db, { ...used, agent: "sentiment_analyst", kind: "read" });
    if (index < 12) logNewsUsage(db, { ...used, agent: "portfolio_manager", kind: "cited" });
    if (index === 0) logNewsUsage(db, { ...used, agent: "portfolio_manager", kind: "forwarded", note: "Watch this" });
  }

  for (const [kind, days, title, ticker, importance, actual, forecast, previous] of CALENDAR) {
    const ts = at(-days * 1440);
    insertCalendarEvent(db, { kind, ts, title, ticker, country: "US", importance, actual, forecast, previous });
  }
}
