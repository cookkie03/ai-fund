/** Yahoo Finance (unofficial, keyless) through the yahoo-finance2 library. */
import YahooFinance from "yahoo-finance2";
import { z } from "zod";
import { toIso } from "../../clock.ts";
import { errorText, logger } from "../../log.ts";
import type { CompanyProfile, NewsArticle, PriceBar } from "../contracts.ts";
import { addDays, dayStart, wallClock } from "../vendor-times.ts";
import { fetchText, parseAnswer, parseJson, VendorUnavailable, waitTurn } from "./http.ts";

const log = logger("data.yahoo");
/** Sends the library's messages to the debug log only. */
const quiet = (...parts: unknown[]) => log.debug(parts.join(" "));

/** Every request of the library waits its turn and has a timeout. */
async function limitedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  await waitTurn(url);
  const response = await fetch(input, { ...init, signal: AbortSignal.timeout(20_000) });
  // Thrown here so the library does not print the address, which holds its session token.
  if (response.status === 429 || response.status >= 500) {
    throw new VendorUnavailable(`${url.hostname}: HTTP ${response.status}`);
  }
  return response;
}

const yahoo = new YahooFinance({
  suppressNotices: ["yahooSurvey", "ripHistorical"],
  versionCheck: false,
  validation: { logErrors: false },
  logger: { info: quiet, warn: quiet, error: quiet, debug: quiet, dir: quiet },
  fetch: limitedFetch,
});
// We check the answers ourselves with zod: Yahoo adds fields often and the library's schemas lag.
const RAW = { validateResult: false } as const;

/** Runs a library call; `null` when Yahoo does not know the symbol. */
async function ask<T extends z.ZodType>(schema: T, call: () => Promise<unknown>): Promise<z.output<T> | null> {
  let answer: unknown;
  try {
    answer = await call();
  } catch (error) {
    if (/No data found|Quote not found/.test(errorText(error))) return null;
    if (error instanceof VendorUnavailable) throw error;
    throw new VendorUnavailable(`yfinance: ${errorText(error).slice(0, 200)}`);
  }
  return parseAnswer("yfinance", schema, answer);
}

const price = z.number().nullish();
const chartAnswer = z.object({
  meta: z.object({ exchangeTimezoneName: z.string() }),
  quotes: z.array(z.object({ date: z.date(), open: price, high: price, low: price, close: price, volume: price })),
});

const INTERVALS = {
  "1m": "1m", "2m": "2m", "5m": "5m", "15m": "15m", "30m": "30m", "60m": "60m", "90m": "90m", "1h": "1h",
  "1d": "1d", "5d": "5d", "1w": "1wk",
} as const;

// How many days back Yahoo serves intraday bars.
const HISTORY_DAYS: Record<string, number> = {
  "1m": 7, "2m": 58, "5m": 58, "15m": 58, "30m": 58, "90m": 58, "60m": 729, "1h": 729,
};

/**
 * The bars between two instants (their UTC days, both included), adjusted for splits but not for
 * dividends. A daily or weekly bar is at 00:00 UTC of its day on the exchange.
 */
export async function yahooHistory(symbol: string, start: Date, end: Date, interval: string): Promise<PriceBar[]> {
  const vendorInterval = INTERVALS[interval as keyof typeof INTERVALS];
  if (!vendorInterval) throw new Error(`Unsupported bar interval: ${interval}`);
  const first = start.toISOString().slice(0, 10);
  const last = end.toISOString().slice(0, 10);
  const days = HISTORY_DAYS[interval];
  const oldest = days ? addDays(new Date().toISOString().slice(0, 10), -days) : first;
  const period1 = addDays(oldest > first ? oldest : first, -1); // the exchange day can start before the UTC day
  const answer = await ask(chartAnswer, () =>
    yahoo.chart(symbol, { period1: dayStart(period1), interval: vendorInterval }, RAW));
  if (!answer) return [];
  const zone = answer.meta.exchangeTimezoneName;
  return answer.quotes.flatMap((quote) => {
    const day = wallClock(quote.date, zone).day;
    if (!quote.open || quote.open < 0 || day < first || day > last) return [];
    const { open, high, low, close, volume } = quote;
    if (high == null || low == null || close == null || volume == null) {
      throw new VendorUnavailable(`yfinance: incomplete bar of ${symbol} on ${day}`);
    }
    const ts = toIso(days ? quote.date : dayStart(day));
    return [{ symbol, ts, interval, o: open, h: high, l: low, c: close, v: volume, source: "openbb:yfinance" }];
  });
}

const modules = z.record(z.string(), z.record(z.string(), z.unknown()).nullish().catch(null));

/** The quoteSummary modules of a symbol as one flat record, the way yfinance's `info` is. */
async function info(symbol: string): Promise<Record<string, unknown> | null> {
  const answer = await ask(modules, () =>
    yahoo.quoteSummary(symbol, {
      modules: ["quoteType", "assetProfile", "defaultKeyStatistics", "financialData", "summaryDetail", "price"],
    }, RAW));
  if (!answer) return null;
  return Object.assign({}, ...Object.values(answer).map((module) => module ?? {})) as Record<string, unknown>;
}

// our name: Yahoo's name
const METRICS: Record<string, string> = {
  market_cap: "marketCap", pe_ratio: "trailingPE", forward_pe: "forwardPE", peg_ratio: "pegRatio",
  enterprise_to_ebitda: "enterpriseToEbitda",
  earnings_growth: "earningsGrowth", earnings_growth_quarterly: "earningsQuarterlyGrowth",
  revenue_per_share: "revenuePerShare", revenue_growth: "revenueGrowth",
  enterprise_to_revenue: "enterpriseToRevenue", quick_ratio: "quickRatio",
  current_ratio: "currentRatio", debt_to_equity: "debtToEquity", gross_margin: "grossMargins",
  operating_margin: "operatingMargins", ebitda_margin: "ebitdaMargins", profit_margin: "profitMargins",
  return_on_assets: "returnOnAssets", return_on_equity: "returnOnEquity", dividend_yield: "dividendYield",
  dividend_yield_5y_avg: "fiveYearAvgDividendYield", payout_ratio: "payoutRatio", book_value: "bookValue",
  price_to_book: "priceToBook", enterprise_value: "enterpriseValue", overall_risk: "overallRisk",
  audit_risk: "auditRisk", board_risk: "boardRisk", compensation_risk: "compensationRisk",
  shareholder_rights_risk: "shareHolderRightsRisk", beta: "beta", price_return_1y: "52WeekChange",
};

const CONSENSUS: Record<string, string> = {
  target_high: "targetHighPrice", target_low: "targetLowPrice", target_consensus: "targetMeanPrice",
  target_median: "targetMedianPrice", recommendation: "recommendationKey",
  recommendation_mean: "recommendationMean", number_of_analysts: "numberOfAnalystOpinions",
  current_price: "currentPrice",
};

/** Copies the wanted fields under our names, keeping only texts and finite numbers. */
function pick(source: Record<string, unknown>, names: Record<string, string>): Record<string, number | string> {
  const picked: Record<string, number | string> = {};
  for (const [ours, theirs] of Object.entries(names)) {
    const value = source[theirs];
    if (typeof value === "string") picked[ours] = value;
    else if (typeof value === "number" && Number.isFinite(value)) picked[ours] = value;
  }
  return picked;
}

const pegAnswer = z.object({
  timeseries: z.object({
    result: z.array(z.object({
      trailingPegRatio: z.array(z.object({ reportedValue: z.object({ raw: z.number() }) }).nullable()).optional(),
    })),
  }),
});

/** The trailing PEG ratio is not in quoteSummary; yfinance reads it from the time series too. */
async function trailingPeg(symbol: string): Promise<number | null> {
  const now = Math.floor(Date.now() / 1000);
  const url = "https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/" +
    `${encodeURIComponent(symbol)}?type=trailingPegRatio&period1=${now - 180 * 86_400}&period2=${now}`;
  const text = await fetchText(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (text === null) return null;
  const series = parseAnswer("yfinance", pegAnswer, parseJson("yfinance", text)).timeseries.result[0];
  return series?.trailingPegRatio?.at(-1)?.reportedValue.raw ?? null;
}

/** Valuation, margin and debt ratios; `{}` for a symbol without them (no one-year price change). */
export async function yahooMetrics(symbol: string): Promise<Record<string, number | string>> {
  const source = await info(symbol);
  if (!source || source["52WeekChange"] == null) return {};
  const data = pick(source, METRICS);
  // Stored as yfinance writes them: the yield in percent, the five-year average as a fraction.
  const { dividend_yield: current, dividend_yield_5y_avg: average } = data;
  if (typeof current === "number") data.dividend_yield = Math.round(current * 1e6) / 1e4;
  if (typeof average === "number") data.dividend_yield_5y_avg = average / 100;
  const peg = await trailingPeg(symbol);
  if (peg !== null) data.peg_ratio_ttm = peg;
  return data;
}

/** Analyst price targets and recommendation; `{}` when no analyst covers the symbol. */
export async function yahooConsensus(symbol: string): Promise<Record<string, number | string>> {
  const source = await info(symbol);
  if (!source || source.numberOfAnalystOpinions == null) return {};
  return pick(source, CONSENSUS);
}

const text = z.string().nullish();
const profileAnswer = z.object({
  quoteType: z.object({ quoteType: text, longName: text }).nullish(),
  assetProfile: z.object({ sector: text, industry: text }).nullish(),
});

/** Name, sector, industry and type of a security; `null` when Yahoo does not know it. */
export async function yahooProfile(symbol: string): Promise<CompanyProfile | null> {
  const answer = await ask(profileAnswer, () =>
    yahoo.quoteSummary(symbol, { modules: ["quoteType", "assetProfile"] }, RAW));
  if (!answer) return null;
  return {
    symbol,
    name: answer.quoteType?.longName ?? symbol,
    sector: answer.assetProfile?.sector ?? "",
    industry: answer.assetProfile?.industry ?? "",
    issue_type: answer.quoteType?.quoteType ?? null,
  };
}

const timeSeries = z.array(z.looseObject({ date: z.date() }));

/** The rows of one statement, one per period end, as Yahoo names them. */
export async function yahooTimeSeries(symbol: string, type: "annual" | "quarterly", module: string) {
  const period1 = addDays(new Date().toISOString().slice(0, 10), type === "annual" ? -6 * 366 : -3 * 366);
  const answer = await ask(timeSeries, () =>
    yahoo.fundamentalsTimeSeries(symbol, { period1, type, module }, RAW));
  return (answer ?? []) as ({ date: Date } & Record<string, unknown>)[];
}

const searchAnswer = z.object({
  news: z.array(z.object({
    title: z.string(),
    publisher: text,
    link: text,
    providerPublishTime: z.union([z.date(), z.number().transform((seconds) => new Date(seconds * 1000))]),
  })),
});

/** Recent news about a symbol, from Yahoo's search; there is no summary. */
export async function yahooNews(symbol: string): Promise<NewsArticle[]> {
  const answer = await ask(searchAnswer, () => yahoo.search(symbol, { newsCount: 20, quotesCount: 0 }, RAW));
  return (answer?.news ?? []).flatMap((item) => {
    if (!item.title || !item.link) return [];
    const published_at = toIso(item.providerPublishTime);
    const source = item.publisher ?? "yfinance";
    return [{ headline: item.title.trim(), summary: null, url: item.link, published_at, source, symbols: [symbol] }];
  });
}

/** The daily closes of a currency pair such as `EURUSD`, oldest first, at 00:00 UTC of the day. */
export async function yahooFxCloses(pair: string, start: Date, end: Date): Promise<{ ts: string; close: number }[]> {
  const bars = await yahooHistory(`${pair}=X`, start, end, "1d");
  return bars.map((bar) => ({ ts: bar.ts, close: bar.c }));
}
