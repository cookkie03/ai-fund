import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MIN_OBSERVATIONS,
  PERIODS,
  type Point,
  computePerformance,
  drawdownSeries,
  periodStart,
  pySum,
} from "../../src/analysis/portfolio-metrics.ts";

const EQUITY = [100, 110, 99, 105, 120, 108];

/** Daily points from 1 March 2026, one per day, at 21:00 UTC. */
function points(values: number[]): Point[] {
  return values.map((value, index) => [`2026-03-${String(index + 1).padStart(2, "0")}T21:00:00Z`, value]);
}

const TWENTY_ONE = [
  100, 102.5, 101.2, 105.9, 104.4, 110.1, 108.3, 111, 109.7, 115.2, 113, 118.4, 117.1, 120, 119.2, 121.5, 118.9, 122,
  124.3, 123.1, 125.8,
];

test("drawdown series is value over the previous peak minus one", () => {
  const drawdowns = drawdownSeries(EQUITY);
  assert.equal(drawdowns[0], 0);
  assert.ok(Math.abs(drawdowns[2]! - -0.1) < 1e-12);
  assert.ok(Math.abs(drawdowns[5]! - -0.1) < 1e-12);
});

test("pySum adds floats with compensation, as Python 3.12 does", () => {
  assert.equal(pySum([1e16, 1, -1e16]), 1);
  assert.equal(pySum([]), 0);
});

test("return, drawdown, volatility, Sharpe and Sortino match the Python values", () => {
  const perf = computePerformance(points(TWENTY_ONE), []);
  assert.equal(perf.observations, 21);
  assert.equal(perf.return_fraction, 0.258);
  assert.equal(perf.realized_pnl, 0);
  assert.equal(perf.max_drawdown_fraction, -0.02139917695473248);
  assert.equal(perf.current_drawdown_fraction, 0);
  assert.equal(perf.volatility_annualized, 0.4107289140892357);
  assert.equal(perf.sharpe, 7.273849358987017);
  assert.equal(perf.sortino, 19.585251800412962);
  const names = perf.insufficient.map((item) => item.metric);
  assert.deepEqual(names, ["win_rate", "profit_factor", "expectancy", "expectancy_r"]);
});

test("metrics on too few observations are null and listed with the reason", () => {
  const perf = computePerformance(points([100, 101, 102]), []);
  assert.equal(perf.observations, 3);
  assert.equal(perf.sharpe, null);
  assert.equal(perf.sortino, null);
  assert.equal(perf.volatility_annualized, null);
  assert.ok(Math.abs(perf.return_fraction! - 0.02) < 1e-12);
  const names = perf.insufficient.map((item) => item.metric);
  assert.ok(names.includes("sharpe") && names.includes("sortino") && names.includes("volatility_annualized"));
  for (const item of perf.insufficient) assert.equal(item.min_observations, MIN_OBSERVATIONS[item.metric]);
});

test("an empty series gives nothing but zeros", () => {
  const perf = computePerformance([], []);
  assert.equal(perf.observations, 0);
  assert.equal(perf.return_fraction, null);
  assert.equal(perf.max_drawdown_fraction, null);
  assert.equal(perf.benchmark, null);
});

test("trade statistics match the Python values", () => {
  const trades = [
    { pnl: 300, rMultiple: 3 },
    { pnl: -100, rMultiple: -1 },
    { pnl: 200, rMultiple: 2 },
    { pnl: -100, rMultiple: -1 },
  ];
  const perf = computePerformance(points(EQUITY), trades, { minObs: 3, minTrades: 3 });
  assert.equal(perf.trades_closed, 4);
  assert.equal(perf.win_rate, 0.5);
  assert.equal(perf.profit_factor, 2.5);
  assert.equal(perf.expectancy, 75);
  assert.equal(perf.expectancy_r, 0.75);
  assert.equal(perf.realized_pnl, 300);
});

test("trade statistics are null below the minimum number of trades", () => {
  const perf = computePerformance(points(EQUITY), [{ pnl: 10, rMultiple: 1 }], { minObs: 3 });
  assert.equal(perf.win_rate, null);
  assert.equal(perf.profit_factor, null);
  assert.equal(perf.expectancy, null);
  assert.equal(perf.trades_closed, 1);
});

test("profit factor without losses is null, not infinite", () => {
  const trades = Array.from({ length: 5 }, () => ({ pnl: 10, rMultiple: 1 }));
  const perf = computePerformance(points(EQUITY), trades, { minObs: 3, minTrades: 3 });
  assert.equal(perf.profit_factor, null);
  assert.equal(perf.win_rate, 1);
});

test("benchmark beta and correlation: a portfolio at twice the benchmark returns has beta 2", () => {
  const bench = [100, 102, 101, 104, 110, 105];
  const equity = [100];
  for (let i = 1; i < bench.length; i++) {
    equity.push(equity[i - 1]! * (1 + 2 * (bench[i]! / bench[i - 1]! - 1)));
  }
  const perf = computePerformance(points(equity), [], { benchmark: ["SPY", points(bench)], minObs: 3 });
  assert.equal(perf.benchmark?.ticker, "SPY");
  assert.ok(Math.abs(perf.benchmark!.beta! - 2) < 1e-12);
  assert.ok(Math.abs(perf.benchmark!.correlation! - 1) < 1e-12);
  assert.ok(Math.abs(perf.benchmark!.return_fraction! - 0.05) < 1e-12);
});

test("a benchmark without enough points is null", () => {
  assert.equal(computePerformance(points(EQUITY), [], { benchmark: ["SPY", []], minObs: 3 }).benchmark, null);
  assert.equal(computePerformance(points(EQUITY), [], { minObs: 3 }).benchmark, null);
});

test("period starts: calendar months, leap years and year start", () => {
  const now = new Date("2026-11-22T12:00:00Z");
  assert.equal(periodStart("1D", now)?.toISOString(), "2026-11-21T12:00:00.000Z");
  assert.equal(periodStart("1W", now)?.toISOString(), "2026-11-15T12:00:00.000Z");
  assert.equal(periodStart("1M", now)?.toISOString(), "2026-10-22T12:00:00.000Z");
  assert.equal(periodStart("3M", now)?.toISOString(), "2026-08-22T12:00:00.000Z");
  assert.equal(periodStart("YTD", now)?.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(periodStart("1Y", now)?.toISOString(), "2025-11-22T12:00:00.000Z");
  assert.equal(periodStart("ALL", now), null);
  assert.equal(periodStart("1y", now)?.toISOString(), "2025-11-22T12:00:00.000Z");
  assert.throws(() => periodStart("7Y", now), /Unknown period/);
});

test("six months and five years are calendar based; 31 March minus 1 month is 28 February", () => {
  const now = new Date("2026-08-31T12:00:00Z");
  assert.equal(periodStart("6M", now)?.toISOString(), "2026-02-28T12:00:00.000Z");
  assert.equal(periodStart("5Y", now)?.toISOString(), "2021-08-31T12:00:00.000Z");
  assert.equal(periodStart("1Y", new Date("2028-02-29T00:00:00Z"))?.toISOString(), "2027-02-28T00:00:00.000Z");
  assert.equal(periodStart("1M", new Date("2026-03-31T07:30:00Z"))?.toISOString(), "2026-02-28T07:30:00.000Z");
  for (const period of PERIODS) assert.equal(periodStart(period, now) === null, period === "ALL");
});
