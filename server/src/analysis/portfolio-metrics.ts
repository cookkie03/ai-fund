/**
 * Portfolio performance metrics: pure functions, no I/O.
 * The formulas are documented in `docs/frontend.md` (section Portfolio numbers). A metric with insufficient data is
 * `null` and is listed in `insufficient`: never a number calculated on 3 points.
 */

// US stock market. Other markets and their calendars: issue #84.
/** Days used to annualize volatility and ratios. */
export const TRADING_DAYS_PER_YEAR = 252;

// Minimum thresholds: observations (daily equity points) or closed trades, depending on the metric.
/** Minimum data per metric: daily observations, or closed trades for the trade metrics. */
export const MIN_OBSERVATIONS: Record<string, number> = {
  volatility_annualized: 10,
  sharpe: 20,
  sortino: 20,
  beta: 20,
  correlation: 20,
  win_rate: 5,
  profit_factor: 5,
  expectancy: 5,
  expectancy_r: 5,
};

/** The periods the cockpit offers. */
export const PERIODS = ["1D", "1W", "1M", "3M", "6M", "YTD", "1Y", "5Y", "ALL"] as const;
const PERIOD_MONTHS: Record<string, number> = { "1M": 1, "3M": 3, "6M": 6, "1Y": 12, "5Y": 60 };
const TRADE_METRICS = new Set(["win_rate", "profit_factor", "expectancy", "expectancy_r"]);
const DAY_MS = 86_400_000;

/** A timestamp (ISO text, UTC) and a value. */
export type Point = [string, number];

/** Outcome of a closed trade: PnL in currency and R multiple (null if the risk is unknown). */
export type TradeStat = { pnl: number; rMultiple: number | null };

/** A metric that was not calculated, with the reason and the threshold. */
export type Insufficient = { metric: string; reason: string; min_observations: number };
/** Return, beta and correlation of the portfolio against a benchmark. */
export type Benchmark = {
  ticker: string;
  return_fraction: number | null;
  beta: number | null;
  correlation: number | null;
};
/** The metrics of one window; a metric with too little data is null. */
export type Performance = {
  observations: number;
  return_fraction: number | null;
  realized_pnl: number;
  max_drawdown_fraction: number | null;
  current_drawdown_fraction: number | null;
  volatility_annualized: number | null;
  sharpe: number | null;
  sortino: number | null;
  win_rate: number | null;
  profit_factor: number | null;
  expectancy: number | null;
  expectancy_r: number | null;
  trades_closed: number;
  benchmark: Benchmark | null;
  insufficient: Insufficient[];
};

/**
 * Sum of floats with Neumaier compensation, as Python 3.12+ `sum()` does, so that the results match.
 * Plain `reduce` would differ in the last digits.
 */
export function pySum(values: readonly number[]): number {
  let total = 0;
  let compensation = 0;
  for (const value of values) {
    const next = total + value;
    if (Math.abs(total) >= Math.abs(value)) compensation += total - next + value;
    else compensation += value - next + total;
    total = next;
  }
  return compensation !== 0 && Number.isFinite(compensation) ? total + compensation : total;
}

/** Start of the window for `period`; `null` for ALL. Throws when the period is unknown. */
export function periodStart(period: string, now: Date): Date | null {
  const name = period.toUpperCase();
  if (name === "ALL") return null;
  if (name === "1D") return new Date(now.getTime() - DAY_MS);
  if (name === "1W") return new Date(now.getTime() - 7 * DAY_MS);
  if (Object.hasOwn(PERIOD_MONTHS, name)) return minusMonths(now, PERIOD_MONTHS[name]!);
  if (name === "YTD") return new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  throw new Error(`Unknown period: ${period}. Allowed: ${PERIODS.join(", ")}`);
}

/**
 * The same day `months` earlier, or the last day of that month when it is shorter.
 * 31 March minus 1 month is 28 February (29 in a leap year).
 */
function minusMonths(now: Date, months: number): Date {
  // Count months from year 0, so that going back past January changes the year by itself.
  const index = now.getUTCFullYear() * 12 + now.getUTCMonth() - months;
  const year = Math.floor(index / 12);
  const month = index - year * 12;
  for (let day = now.getUTCDate(); ; day--) {
    const candidate = new Date(now.getTime());
    candidate.setUTCFullYear(year, month, day);
    if (candidate.getUTCMonth() === month) return candidate;
  }
}

/** Drawdown per point: value / previous peak - 1 (<= 0). */
export function drawdownSeries(values: readonly number[]): number[] {
  let peak = -Infinity;
  return values.map((value) => {
    peak = Math.max(peak, value);
    return peak > 0 ? value / peak - 1 : 0;
  });
}

/** Last point of each day (YYYY-MM-DD), in chronological order. */
function dailyPoints(points: readonly Point[]): Point[] {
  const byDay = new Map<string, number>();
  const sorted = [...points].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [timestamp, value] of sorted) byDay.set(timestamp.slice(0, 10), value);
  return [...byDay].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Simple returns; a step from a zero value has no return. */
function returnsOf(values: readonly number[]): number[] {
  const result: number[] = [];
  for (let i = 1; i < values.length; i++) {
    if (values[i - 1] !== 0) result.push(values[i]! / values[i - 1]! - 1);
  }
  return result;
}

/** The average of the numbers. */
function mean(values: readonly number[]): number {
  return pySum(values) / values.length;
}

/** Sample standard deviation (divides by n - 1). */
function stdev(values: readonly number[]): number {
  const average = mean(values);
  return Math.sqrt(pySum(values.map((x) => (x - average) * (x - average))) / (values.length - 1));
}

/** Return, beta and correlation of a benchmark against the equity; null with fewer than 2 common days. */
function benchmarkStats(
  ticker: string,
  benchPoints: readonly Point[],
  dailyEquity: Point[],
  minObs: number | undefined,
): Benchmark | null {
  const bench = new Map(dailyPoints(benchPoints));
  if (bench.size < 2 || dailyEquity.length < 2) return null;
  const aligned: [number, number][] = [];
  for (const [day, value] of dailyEquity) {
    const benchValue = bench.get(day);
    if (benchValue !== undefined) aligned.push([value, benchValue]);
  }
  if (aligned.length < 2) return null;
  const equityReturns = returnsOf(aligned.map((pair) => pair[0]));
  const benchReturns = returnsOf(aligned.map((pair) => pair[1]));
  const n = Math.min(equityReturns.length, benchReturns.length);
  const threshold = minObs ?? MIN_OBSERVATIONS.beta!;
  let beta: number | null = null;
  let correlation: number | null = null;
  if (n >= Math.max(threshold, 2)) {
    const pr = equityReturns.slice(0, n);
    const br = benchReturns.slice(0, n);
    const meanP = mean(pr);
    const meanB = mean(br);
    const cov = pySum(pr.map((p, i) => (p - meanP) * (br[i]! - meanB))) / (n - 1);
    const varB = pySum(br.map((b) => (b - meanB) * (b - meanB))) / (n - 1);
    const varP = pySum(pr.map((p) => (p - meanP) * (p - meanP))) / (n - 1);
    if (varB > 0) beta = cov / varB;
    if (varB > 0 && varP > 0) correlation = cov / Math.sqrt(varB * varP);
  }
  const benchValues = aligned.map((pair) => pair[1]);
  return {
    ticker,
    return_fraction: benchValues[0] !== 0 ? benchValues[benchValues.length - 1]! / benchValues[0]! - 1 : null,
    beta,
    correlation,
  };
}

/**
 * Metrics for the window `equityPoints` (already filtered, timestamp and equity).
 * `minObs` and `minTrades` replace the default thresholds (tests and tuning only). The risk-free rate is 0.
 */
export function computePerformance(
  equityPoints: readonly Point[],
  trades: readonly TradeStat[],
  options: { benchmark?: [string, readonly Point[]]; minObs?: number; minTrades?: number } = {},
): Performance {
  const daily = dailyPoints(equityPoints);
  const values = daily.map((point) => point[1]);
  const n = values.length;
  const insufficient: Insufficient[] = [];

  // Records the metric as insufficient when there is too little data; the caller then skips it.
  const enough = (metric: string, have: number, override: number | undefined): boolean => {
    const threshold = override ?? MIN_OBSERVATIONS[metric]!;
    if (have >= threshold) return true;
    const unit = TRADE_METRICS.has(metric) ? "closed trades" : "daily observations";
    insufficient.push({
      metric,
      reason: `at least ${threshold} ${unit}, available ${have}`,
      min_observations: MIN_OBSERVATIONS[metric]!,
    });
    return false;
  };

  let ret: number | null = null;
  if (n >= 2 && values[0] !== 0) ret = values[n - 1]! / values[0]! - 1;
  let maxDrawdown: number | null = null;
  let currentDrawdown: number | null = null;
  if (n >= 1) {
    const drawdowns = drawdownSeries(values);
    maxDrawdown = Math.min(...drawdowns);
    currentDrawdown = drawdowns[n - 1]!;
  }

  const rets = returnsOf(values);
  let volatility: number | null = null;
  let sharpe: number | null = null;
  let sortino: number | null = null;
  if (enough("volatility_annualized", n, options.minObs) && rets.length >= 2) {
    volatility = stdev(rets) * Math.sqrt(TRADING_DAYS_PER_YEAR);
  }
  if (enough("sharpe", n, options.minObs) && rets.length >= 2) {
    const sd = stdev(rets);
    if (sd > 0) sharpe = (mean(rets) / sd) * Math.sqrt(TRADING_DAYS_PER_YEAR);
  }
  if (enough("sortino", n, options.minObs) && rets.length >= 2) {
    const downside = Math.sqrt(pySum(rets.map((r) => Math.min(r, 0) ** 2)) / rets.length);
    if (downside > 0) sortino = (mean(rets) / downside) * Math.sqrt(TRADING_DAYS_PER_YEAR);
  }

  const pnls = trades.map((trade) => trade.pnl);
  const rs = trades.flatMap((trade) => (trade.rMultiple === null ? [] : [trade.rMultiple]));
  const count = trades.length;
  let winRate: number | null = null;
  let profitFactor: number | null = null;
  let expectancy: number | null = null;
  let expectancyR: number | null = null;
  if (enough("win_rate", count, options.minTrades)) {
    winRate = pnls.filter((p) => p > 0).length / count;
  }
  if (enough("profit_factor", count, options.minTrades)) {
    const gains = pySum(pnls.filter((p) => p > 0));
    const losses = -pySum(pnls.filter((p) => p < 0));
    profitFactor = losses > 0 ? gains / losses : null;
  }
  if (enough("expectancy", count, options.minTrades)) expectancy = mean(pnls);
  if (enough("expectancy_r", rs.length, options.minTrades) && rs.length > 0) expectancyR = mean(rs);

  const benchmark = options.benchmark
    ? benchmarkStats(options.benchmark[0], options.benchmark[1], daily, options.minObs)
    : null;

  return {
    observations: n,
    return_fraction: ret,
    realized_pnl: pySum(pnls),
    max_drawdown_fraction: maxDrawdown,
    current_drawdown_fraction: currentDrawdown,
    volatility_annualized: volatility,
    sharpe,
    sortino,
    win_rate: winRate,
    profit_factor: profitFactor,
    expectancy,
    expectancy_r: expectancyR,
    trades_closed: count,
    benchmark,
    insufficient,
  };
}
