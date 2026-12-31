/** The invented prices: bars, indicator lines and the drawings on the chart. */
import type { ReadAnswer } from "../client.ts"
import { ago, companyOf, DAY, hash, HOUR, HUMAN, MIN, NOW, rng, round, type DemoReads, textOf } from "./base.ts"

type Bar = ReadAnswer<"bars">[number]
type Line = (number | null)[]

const STEPS: Record<string, number> = { "1w": 7 * DAY, "1d": DAY, "1h": HOUR, "30m": 30 * MIN, "15m": 15 * MIN }
const barCache = new Map<string, Bar[]>()

/** The last bars of a ticker, ending at its quoted price. */
export function barsFor(ticker: string, timeframe = "1h", limit = 600): Bar[] {
  const key = `${ticker}|${timeframe}|${limit}`
  const cached = barCache.get(key)
  if (cached) return cached

  const { price, vol } = companyOf(ticker)
  const step = STEPS[timeframe] ?? HOUR
  const random = rng(hash(key))
  const count = Math.max(2, Math.min(limit, 900))
  // Walk backwards from the current price so the last bar matches the quoted price.
  const closes: number[] = new Array(count)
  closes[count - 1] = price
  for (let i = count - 2; i >= 0; i--) {
    const drift = ((random() - 0.5) * vol) / Math.sqrt(timeframe === "1d" ? 8 : 24)
    closes[i] = Math.max(1, closes[i + 1] / (1 + drift))
  }
  const bars = closes.map((close, i): Bar => {
    const open = i === 0 ? close * (1 + (random() - 0.5) * 0.004) : closes[i - 1]
    const spread = Math.abs(close - open) + close * vol * (0.25 + random() * 0.5)
    return {
      time: Math.floor((NOW - (count - 1 - i) * step) / 1000),
      open: round(open),
      high: round(Math.max(open, close) + spread * random() * 0.6),
      low: round(Math.min(open, close) - spread * random() * 0.6),
      close: round(close),
      volume: Math.round((600_000 + random() * 2_400_000) * (1 + (vol - 0.01) * 40)),
    }
  })
  barCache.set(key, bars)
  return bars
}

/** The price a ticker has now. */
export const priceOf = (ticker: string) => barsFor(ticker, "1h", 60)[59].close

/** Simple moving average. */
function sma(values: number[], period: number): Line {
  let sum = 0
  return values.map((value, i) => {
    sum += value
    if (i >= period) sum -= values[i - period]
    return i >= period - 1 ? round(sum / period) : null
  })
}

/** Exponential moving average. */
function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1)
  let previous = values[0]
  return values.map((value) => {
    previous = value * k + previous * (1 - k)
    return round(previous)
  })
}

/** Relative strength index. */
function rsi(closes: number[], period: number): Line {
  let gain = 0
  let loss = 0
  return closes.map((close, i) => {
    if (i === 0) return null
    const change = close - closes[i - 1]
    // The first `period` changes are a plain average, the later ones a smoothed one.
    const keep = i <= period ? 1 : (period - 1) / period
    gain = gain * keep + Math.max(0, change) / period
    loss = loss * keep + Math.max(0, -change) / period
    return i < period ? null : round(100 - 100 / (1 + gain / Math.max(loss, 1e-9)))
  })
}

/** Average true range. */
function atr(bars: Bar[], period: number): Line {
  const ranges = bars.map((bar, i) => {
    const before = i === 0 ? bar.open : bars[i - 1].close
    return Math.max(bar.high - bar.low, Math.abs(bar.high - before), Math.abs(bar.low - before))
  })
  return ema(ranges, period).map((value, i) => (i < period - 1 ? null : value))
}

/** The indicator lines asked for by name, such as `ema20` or `macd`. */
function indicatorLines(names: string, bars: Bar[]): Record<string, Line> {
  const closes = bars.map((bar) => bar.close)
  const lines: Record<string, Line> = {}
  for (const name of names.split(",")) {
    const [, kind, window] = /^(ema|sma|rsi|atr)(\d+)$/.exec(name) ?? []
    if (kind === "ema") lines[name] = ema(closes, Number(window))
    else if (kind === "sma") lines[name] = sma(closes, Number(window))
    else if (kind === "rsi") lines[name] = rsi(closes, Number(window))
    else if (kind === "atr") lines[name] = atr(bars, Number(window))
    else if (name === "macd") {
      const slow = ema(closes, 26)
      const macd = ema(closes, 12).map((value, i) => round(value - slow[i]))
      const signal = ema(macd, 9)
      lines.macd_line = macd
      lines.macd_signal = signal
      lines.macd_hist = macd.map((value, i) => round(value - signal[i]))
    }
  }
  return lines
}

export const marketReads = {
  bars: (q) => barsFor(textOf(q.ticker).toUpperCase(), textOf(q.timeframe, "1h"), Number(q.limit ?? 600)),
  indicators: (q) => {
    const ticker = textOf(q.ticker).toUpperCase()
    const timeframe = textOf(q.timeframe, "1h")
    const bars = barsFor(ticker, timeframe, Number(q.limit ?? 600))
    // `series` carries the bar timestamps: the chart aligns an indicator point to its bar.
    return { ticker, timeframe, series: bars.map((bar) => bar.time), indicators: indicatorLines(textOf(q.names, "ema20"), bars) }
  },
  annotations: (q) => {
    const ticker = textOf(q.ticker).toUpperCase()
    const price = priceOf(ticker)
    /** A horizontal line drawn some milliseconds ago. */
    const level = (id: string, author: string, age: number, text: string, at: number) => ({
      id, ticker, timeframe: null, author, created_at: ago(age), updated_at: ago(age),
      status: "active" as const, struck_by: null, struck_at: null,
      drawing: { type: "horizontal_line", points: [{ time: Math.floor((NOW - age) / 1000), price: round(price * at) }], text },
    })
    return [
      level("a-1", HUMAN, 2 * DAY, "support", 0.96),
      level("a-2", "technical_analyst", 6 * HOUR, "resistance", 1.04),
    ]
  },
} satisfies DemoReads
