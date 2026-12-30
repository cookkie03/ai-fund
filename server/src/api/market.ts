/** GET /read/bars and /read/indicators: price bars and indicators computed on the fly for the chart. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  averageTrueRange, exponentialMovingAverage, movingAverageConvergenceDivergence, pivotPoints,
  relativeStrengthIndex, simpleMovingAverage,
} from "../analysis/indicators.ts";
import { dec, type Decimal } from "../decimal.ts";
import { parseTs } from "../runtime/portfolio.ts";
import { runningSettings } from "../runtime/reads/settings.ts";
import type { AccountRuntime } from "../runtime/types.ts";
import { answer, dateTime, hasZone, ReadError, readQuery } from "./reads.ts";

const MAX_BARS = 10_000;
// More bars than any table holds: the chart needs the whole stored history to filter it.
const ALL_BARS = Number.MAX_SAFE_INTEGER;

const range = {
  ticker: z.string(),
  timeframe: z.string().optional(),
  start: dateTime,
  end: dateTime,
  limit: z.string().regex(/^\s*[+-]?\d+\s*$/, "Input should be a valid integer").transform(Number).default(100),
};
const barsQuery = z.object(range);
const indicatorsQuery = z.object({ ...range, names: z.string().default("ema20,rsi14,atr14") });

type Range = z.infer<typeof barsQuery> & { timeframe: string };

/** Throws 422 when the ticker, timeframe, limit or dates of a bars request are not valid. */
function checkRange(query: Range): void {
  const { ticker, timeframe, limit, start, end } = query;
  if (!ticker.trim() || !timeframe.trim() || limit < 1 || limit > MAX_BARS) {
    throw new ReadError(422, "Invalid ticker, timeframe or limit");
  }
  if ((start && !hasZone(start)) || (end && !hasZone(end))) throw new ReadError(422, "Dates must include a timezone");
  if (start && end && Date.parse(start) > Date.parse(end)) throw new ReadError(422, "start must precede end");
}

/** The last `limit` bars between `start` and `end`, oldest first, with `time` in Unix seconds. */
async function chartBars(runtime: AccountRuntime, query: Range) {
  checkRange(query);
  const rows = await runtime.marketData.ohlcv(query.ticker.trim().toUpperCase(), query.timeframe, ALL_BARS);
  const start = query.start ? Date.parse(query.start) : -Infinity;
  const end = query.end ? Date.parse(query.end) : Infinity;
  return rows.flatMap((row) => {
    const ts = parseTs(row.ts)?.getTime();
    if (ts === undefined) throw new Error(`Unreadable time of a ${query.ticker} bar: ${row.ts}`);
    if (ts < start || ts > end) return [];
    return [{ time: Math.floor(ts / 1000), open: row.o, high: row.h, low: row.l, close: row.c, volume: row.v }];
  }).sort((a, b) => a.time - b.time).slice(-query.limit);
}

const WINDOWED = {
  ema: (closes: Decimal[], window: number) => exponentialMovingAverage(closes, window),
  sma: (closes: Decimal[], window: number) => simpleMovingAverage(closes, window),
  rsi: (closes: Decimal[], window: number) => relativeStrengthIndex(closes, window),
};

/** One list per indicator line, as long as the bars: null where there is not enough history. */
function indicatorLines(names: string, highs: Decimal[], lows: Decimal[], closes: Decimal[]) {
  const lines: Record<string, (number | null)[]> = {};
  /** The indicator values as numbers, with nulls in front so there is one per closing price. */
  const padded = (values: Decimal[]) =>
    [...Array<null>(closes.length - values.length).fill(null), ...values.map((value) => Number(value.toString()))];
  for (const raw of names.split(",")) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    const match = /^(ema|sma|rsi|atr)(\d+)$/.exec(name);
    if (match) {
      const window = Number(match[2]);
      if (window < 1 || window > MAX_BARS) throw new ReadError(422, "Invalid indicator window");
      const kind = match[1] as keyof typeof WINDOWED | "atr";
      lines[name] = padded(
        kind === "atr" ? averageTrueRange(highs, lows, closes, window) : WINDOWED[kind](closes, window),
      );
    } else if (name === "macd") {
      // Below the slow window of 26 there is no line at all.
      const found = closes.length >= 26
        ? movingAverageConvergenceDivergence(closes)
        : { macd: [], signal: [], histogram: [] };
      lines.macd_line = padded(found.macd);
      lines.macd_signal = padded(found.signal);
      lines.macd_hist = padded(found.histogram);
    } else if (name === "pivot") {
      const points = pivotPoints(highs, lows, closes);
      ["pivot_p", "pivot_s1", "pivot_s2", "pivot_r1", "pivot_r2"].forEach((key, index) => {
        lines[key] = points.map((point) => Number(point[index]!.toString()));
      });
    } else {
      throw new ReadError(422, `Indicator '${name}' unsupported`);
    }
  }
  return lines;
}

/** The indicators of the selected bars, computed on up to 10000 bars of history before them. */
async function indicators(runtime: AccountRuntime, query: Range & { names: string }) {
  const selected = await chartBars(runtime, query);
  const full = await chartBars(runtime, { ...query, start: undefined, limit: MAX_BARS });
  const lines = indicatorLines(
    query.names,
    full.map((bar) => dec(bar.high)),
    full.map((bar) => dec(bar.low)),
    full.map((bar) => dec(bar.close)),
  );
  const times = new Set(selected.map((bar) => bar.time));
  const indexes = full.flatMap((bar, index) => (times.has(bar.time) ? [index] : []));
  return {
    ticker: query.ticker.trim().toUpperCase(),
    timeframe: query.timeframe,
    series: indexes.map((index) => full[index]!.time),
    indicators: Object.fromEntries(
      Object.entries(lines).map(([name, values]) => [name, indexes.map((index) => values[index]!)]),
    ),
  };
}

/** The query with the account's bar timeframe when none is asked. */
function withTimeframe<T extends { timeframe?: string }>(runtime: AccountRuntime, query: T) {
  return { ...query, timeframe: query.timeframe ?? runningSettings(runtime).market.bar_timeframe };
}

/** `GET /read/bars` and `GET /read/indicators` for the account `resolve` picks. */
export function marketRoutes(resolve: (context: Context) => AccountRuntime): Hono {
  const app = new Hono();
  app.get("/read/bars", (context) => answer(context, () => {
    const runtime = resolve(context);
    return chartBars(runtime, withTimeframe(runtime, readQuery(context, barsQuery)));
  }));
  app.get("/read/indicators", (context) => answer(context, () => {
    const runtime = resolve(context);
    return indicators(runtime, withTimeframe(runtime, readQuery(context, indicatorsQuery)));
  }));
  return app;
}
