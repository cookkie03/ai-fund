/** The tools of the Technical Analyst: quote, bars and indicators. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import {
  averageTrueRange, exponentialMovingAverage, movingAverageConvergenceDivergence, pivotPoints,
  relativeStrengthIndex, simpleMovingAverage,
} from "../analysis/indicators.ts";
import { dec } from "../decimal.ts";
import type { Decimal } from "../decimal.ts";
import type { ToolContext } from "./context.ts";
import type { Bar } from "./market-data.ts";
import { defineTool } from "./tool.ts";

const ticker = z.string().describe("Ticker symbol");

/** The last value of each requested indicator that has enough bars. */
function indicatorValues(bars: Bar[], requested: string[]): Record<string, unknown> {
  /** One price of every bar (high, low or close) as exact decimals. */
  const column = (key: "h" | "l" | "c") => bars.map((bar) => dec(bar[key]));
  const highs = column("h");
  const lows = column("l");
  const closes = column("c");
  /** The last value of a series as a number, or null. */
  const last = (values: Decimal[]) => values.at(-1)?.toNumber() ?? null;
  const results: Record<string, unknown> = {};

  if (requested.includes("SMA") && closes.length >= 20) results.sma20 = last(simpleMovingAverage(closes, 20));
  if (requested.includes("EMA") && closes.length >= 20) results.ema20 = last(exponentialMovingAverage(closes, 20));
  if (requested.includes("RSI") && closes.length > 14) results.rsi14 = last(relativeStrengthIndex(closes, 14));
  if (requested.includes("MACD") && closes.length >= 26) {
    const { macd, signal, histogram } = movingAverageConvergenceDivergence(closes);
    results.macd = { macd: last(macd), signal: last(signal), hist: last(histogram) };
  }
  if (requested.includes("ATR") && closes.length > 14) results.atr14 = last(averageTrueRange(highs, lows, closes, 14));
  const pivots = requested.includes("PIVOT") ? pivotPoints(highs, lows, closes).at(-1) : undefined;
  if (pivots) {
    const [pivot, s1, s2, r1, r2] = pivots.map((value) => value.toNumber());
    results.pivot = { pivot, s1, s2, r1, r2 };
  }
  return results;
}

/** The Technical Analyst's own tools. */
export function technicalAnalystTools(context: ToolContext): ToolSpec[] {
  const { marketData } = context;
  return [
    defineTool({
      name: "quote",
      description: "Fetch current market quote for a ticker.",
      input: z.object({ ticker }),
      execute: ({ ticker }) => marketData.quote(ticker.toUpperCase().trim()),
    }),
    defineTool({
      name: "ohlcv",
      description: "Fetch historical OHLCV bars for a ticker.",
      input: z.object({
        ticker,
        interval: z.enum(["1m", "5m", "15m", "30m", "1h", "1d", "1w"]).nullable().default(null)
          .describe("Bar interval; one of: 1m, 5m, 15m, 30m, 1h, 1d, 1w (defaults to configured timeframe)"),
        limit: z.int().min(1).max(500).default(100).describe("Number of bars"),
      }),
      execute: ({ ticker, interval, limit }) =>
        marketData.ohlcv(ticker.toUpperCase().trim(), interval ?? context.barTimeframe, limit),
    }),
    defineTool({
      name: "indicators",
      description: "Compute technical indicators on the fly (SMA, EMA, RSI, MACD, ATR, pivot).",
      input: z.object({
        ticker,
        indicators: z.array(z.string()).nullable().default(null)
          .describe("Specific indicator names (e.g. ['SMA', 'RSI', 'MACD', 'ATR', 'pivot']), or all if None"),
      }),
      execute: async (args) => {
        const symbol = args.ticker.toUpperCase().trim();
        const bars = await marketData.ohlcv(symbol, context.barTimeframe, 150);
        if (bars.length === 0) return { ticker: symbol, error: "No OHLCV bars available" };
        const requested = args.indicators?.length
          ? args.indicators.map((name) => name.toUpperCase())
          : ["SMA", "EMA", "RSI", "MACD", "ATR", "PIVOT"];
        return { ticker: symbol, ...indicatorValues(bars, requested) };
      },
    }),
  ];
}
