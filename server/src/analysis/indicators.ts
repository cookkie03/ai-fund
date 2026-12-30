/** Technical indicators over price series: moving averages, RSI, MACD, ATR and pivot points (pure functions). */
import { Decimal, dec } from "../decimal.ts";

const ZERO = dec(0);
const ONE = dec(1);
const TWO = dec(2);
const ONE_HUNDRED = dec(100);
const FIFTY = dec(50);

/** A series of values, oldest first. */
export type Series = readonly Decimal[];

/** Sum of decimals, added left to right, starting from zero. */
function sumOf(values: Series): Decimal {
  return values.reduce((total, value) => total.plus(value), ZERO);
}

/** Throws unless the window is a positive number. */
function requireWindow(window: number): void {
  if (window <= 0) throw new Error("window must be positive");
}

/** Throws unless all the series have the same length. */
function requireSameLength(...series: Series[]): void {
  if (series.some((values) => values.length !== series[0]?.length)) {
    throw new Error("highs, lows, and closes must have equal length");
  }
}

/** Arithmetic mean for each complete trailing window. */
export function simpleMovingAverage(values: Series, window: number): Decimal[] {
  requireWindow(window);
  if (values.length < window) return [];
  const result: Decimal[] = [];
  for (let index = window - 1; index < values.length; index++) {
    result.push(sumOf(values.slice(index - window + 1, index + 1)).div(window));
  }
  return result;
}

/** EMA values, seeded with the first complete SMA window. */
export function exponentialMovingAverage(values: Series, window: number): Decimal[] {
  requireWindow(window);
  if (values.length < window) return [];
  const multiplier = TWO.div(window + 1);
  let average = sumOf(values.slice(0, window)).div(window);
  const result = [average];
  for (const value of values.slice(window)) {
    average = value.minus(average).times(multiplier).plus(average);
    result.push(average);
  }
  return result;
}

/** Wilder RSI values, beginning after the first complete change window. */
export function relativeStrengthIndex(values: Series, window: number): Decimal[] {
  requireWindow(window);
  if (values.length <= window) return [];
  const gains: Decimal[] = [];
  const losses: Decimal[] = [];
  for (let i = 1; i < values.length; i++) {
    const change = values[i]!.minus(values[i - 1]!);
    gains.push(Decimal.max(change, ZERO));
    losses.push(Decimal.max(change.negated(), ZERO));
  }
  let averageGain = sumOf(gains.slice(0, window)).div(window);
  let averageLoss = sumOf(losses.slice(0, window)).div(window);

  /** The RSI from the current average gain and loss; 100 with no losses, 50 when the price never moved. */
  const rsi = (): Decimal => {
    if (averageLoss.isZero()) return averageGain.isZero() ? FIFTY : ONE_HUNDRED;
    const relativeStrength = averageGain.div(averageLoss);
    return ONE_HUNDRED.minus(ONE_HUNDRED.div(ONE.plus(relativeStrength)));
  };

  const result = [rsi()];
  for (let i = window; i < gains.length; i++) {
    averageGain = averageGain.times(window - 1).plus(gains[i]!).div(window);
    averageLoss = averageLoss.times(window - 1).plus(losses[i]!).div(window);
    result.push(rsi());
  }
  return result;
}

/** MACD line, signal line and histogram, from EMA components. */
export function movingAverageConvergenceDivergence(
  values: Series,
  fastWindow = 12,
  slowWindow = 26,
  signalWindow = 9,
): { macd: Decimal[]; signal: Decimal[]; histogram: Decimal[] } {
  requireWindow(fastWindow);
  requireWindow(slowWindow);
  requireWindow(signalWindow);
  if (fastWindow >= slowWindow) throw new Error("fast_window must be less than slow_window");
  const fast = exponentialMovingAverage(values, fastWindow);
  const slow = exponentialMovingAverage(values, slowWindow);
  const macd = slow.map((slowValue, index) => fast[index + slowWindow - fastWindow]!.minus(slowValue));
  const signal = exponentialMovingAverage(macd, signalWindow);
  const histogram = signal.map((signalValue, index) => macd[index + signalWindow - 1]!.minus(signalValue));
  return { macd, signal, histogram };
}

/** Wilder ATR values from aligned high, low and close series. */
export function averageTrueRange(highs: Series, lows: Series, closes: Series, window: number): Decimal[] {
  requireWindow(window);
  requireSameLength(highs, lows, closes);
  if (closes.length <= window) return [];
  const trueRanges: Decimal[] = [];
  for (let i = 1; i < closes.length; i++) {
    const high = highs[i]!;
    const low = lows[i]!;
    const previousClose = closes[i - 1]!;
    trueRanges.push(
      Decimal.max(high.minus(low), high.minus(previousClose).abs(), low.minus(previousClose).abs()),
    );
  }
  let average = sumOf(trueRanges.slice(0, window)).div(window);
  const result = [average];
  for (const trueRange of trueRanges.slice(window)) {
    average = average.times(window - 1).plus(trueRange).div(window);
    result.push(average);
  }
  return result;
}

/** Classic pivot, support and resistance levels for each period, in the order of the Python version. */
export function pivotPoints(
  highs: Series,
  lows: Series,
  closes: Series,
): [Decimal, Decimal, Decimal, Decimal, Decimal][] {
  requireSameLength(highs, lows, closes);
  return highs.map((high, index) => {
    const low = lows[index]!;
    const close = closes[index]!;
    const pivot = high.plus(low).plus(close).div(3);
    const range = high.minus(low);
    return [
      pivot,
      pivot.times(2).minus(high),
      pivot.times(2).minus(low),
      pivot.plus(range),
      pivot.minus(range),
    ];
  });
}
