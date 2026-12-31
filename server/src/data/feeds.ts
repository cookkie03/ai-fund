/** One function per kind of symbol data: ask the account's vendors and return our records. */
import { bySymbol, canonical, type DataAccount, orderFor, secUserAgent, today } from "./account.ts";
import type { Figures, InsiderTrade, NewsArticle, PriceBar, SectorPerformance, Security } from "./contracts.ts";
import { askInOrder } from "./routes.ts";
import { addDays, dayStart } from "./vendor-times.ts";
import { alpacaNews } from "./vendors/alpaca-news.ts";
import { secInsiderTrades } from "./vendors/sec-insider.ts";
import { yahooConsensus, yahooHistory, yahooMetrics, yahooNews, yahooProfile } from "./vendors/yahoo.ts";
import { errorText, logger } from "../log.ts";

const log = logger("data.feeds");

/** The bars of a symbol between two instants, from one vendor only. */
export async function priceBars(
  account: DataAccount,
  symbol: string,
  start: Date,
  end: Date,
  interval = "1d",
): Promise<PriceBar[]> {
  const ticker = canonical(symbol);
  return askInOrder(orderFor(account, "prices"), async (vendor) => {
    const bars = await bySymbol(account, vendor, ticker, [] as PriceBar[],
      (spelling) => yahooHistory(spelling, start, end, interval), (found) => found.length === 0);
    return bars.map((bar) => ({ ...bar, symbol: ticker }));
  });
}

/** News about the symbols; Alpaca keeps to `[start, end)`, Yahoo gives its latest articles. */
export async function news(account: DataAccount, symbols: string[], start: Date, end: Date): Promise<NewsArticle[]> {
  const tickers = [...new Set(symbols.map(canonical))];
  return askInOrder(orderFor(account, "news"), async (vendor) => {
    if (vendor === "alpaca") {
      const { ALPACA_API_KEY: key = "", ALPACA_SECRET_KEY: secret = "" } = account.credentials;
      return alpacaNews(tickers, start, end, key, secret);
    }
    const articles = new Map<string, NewsArticle>();
    for (const ticker of tickers) {
      const found = await bySymbol(account, vendor, ticker, [] as NewsArticle[], yahooNews, (list) => !list.length);
      for (const article of found) {
        const known = articles.get(article.url);
        if (known) known.symbols.push(ticker);
        else articles.set(article.url, { ...article, symbols: [ticker] });
      }
    }
    return [...articles.values()];
  });
}

/** Ratios or ratings of a symbol, from the first vendor that answers. */
async function figures(
  account: DataAccount,
  kind: "ratios" | "ratings",
  symbol: string,
  fetch: (spelling: string) => Promise<Record<string, number | string>>,
): Promise<Figures> {
  return askInOrder(orderFor(account, kind), async (vendor) => ({
    source: `openbb:${vendor}`, // the stored source name from before OpenBB was replaced
    data: await bySymbol(account, vendor, canonical(symbol), {}, fetch, (found) => !Object.keys(found).length),
  }));
}

/** The financial ratios of a symbol. */
export function ratios(account: DataAccount, symbol: string): Promise<Figures> {
  return figures(account, "ratios", symbol, yahooMetrics);
}

/** Analyst consensus. */
export function ratings(account: DataAccount, symbol: string): Promise<Figures> {
  return figures(account, "ratings", symbol, yahooConsensus);
}

/** Name, sector and industry; `null` when the vendor does not know the symbol. */
export async function security(account: DataAccount, symbol: string): Promise<Security | null> {
  const ticker = canonical(symbol);
  return askInOrder(orderFor(account, "securities"), async (vendor) => {
    const profile = await bySymbol(account, vendor, ticker, null, yahooProfile, (found) => found === null);
    if (!profile) return null;
    const { sector, industry } = profile;
    const name = profile.name === profile.symbol ? ticker : profile.name;
    return { symbol: ticker, name, sector, industry, source: `openbb:${vendor}` };
  });
}

/** The trades of company insiders on a symbol. */
export async function insiderTrades(account: DataAccount, symbol: string): Promise<InsiderTrade[]> {
  const ticker = canonical(symbol);
  return askInOrder(orderFor(account, "insider"), async (vendor) => {
    const trades = await bySymbol(account, vendor, ticker, [] as InsiderTrade[],
      (spelling) => secInsiderTrades(spelling, secUserAgent(account)), (found) => found.length === 0);
    return trades.map((trade) => ({ ...trade, symbol: ticker }));
  });
}

const SECTOR_ETFS = {
  XLK: "Technology", XLF: "Financial", XLE: "Energy", XLV: "Health Care", XLY: "Consumer Discretionary",
  XLP: "Consumer Staples", XLI: "Industrial", XLB: "Materials", XLU: "Utilities", XLRE: "Real Estate",
  XLC: "Communication Services",
};
const PERIODS = { "1d": 1, "1w": 5, "1m": 21, "3m": 63 }; // trading days back

/** The percent change of each sector's fund over a day, a week, a month and a quarter. */
export async function sectorPerformance(account: DataAccount): Promise<SectorPerformance[]> {
  const ts = today();
  const start = dayStart(addDays(ts, -95));
  const rows: SectorPerformance[] = [];
  const errors: string[] = [];
  for (const [symbol, sector] of Object.entries(SECTOR_ETFS)) {
    try {
      const closes = (await priceBars(account, symbol, start, dayStart(ts))).map((bar) => bar.c);
      if (closes.length < 2) continue;
      /** The percent change from `back` trading days ago to the last close, or null. */
      const change = (back: number) => {
        const last = closes.at(-1) as number;
        const before = closes.at(-1 - back);
        return before ? Math.round(((last - before) / before) * 1e6) / 1e4 : null;
      };
      const perf = { "1d": change(PERIODS["1d"]), "1w": change(PERIODS["1w"]), "1m": change(PERIODS["1m"]),
        "3m": change(PERIODS["3m"]) };
      rows.push({ sector, ts, perf, source: `openbb:${orderFor(account, "sector_performance")[0]}` });
    } catch (error) {
      log.warning(`Sector performance of ${symbol} failed: ${errorText(error)}`);
      errors.push(`${symbol}: ${errorText(error)}`);
    }
  }
  if (errors.length && !rows.length) throw new Error(`Sector performance unavailable: ${errors.join("; ")}`);
  return rows;
}
