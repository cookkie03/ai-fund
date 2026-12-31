import assert from "node:assert/strict";
import { test } from "node:test";
import { dec } from "../../src/decimal.ts";
import {
  averageTrueRange,
  exponentialMovingAverage,
  movingAverageConvergenceDivergence,
  pivotPoints,
  relativeStrengthIndex,
  simpleMovingAverage,
} from "../../src/analysis/indicators.ts";

/** The texts turned into exact decimals. */
const decimals = (values: string[]) => values.map((value) => dec(value));
/** The values turned back into texts. */
const texts = (values: readonly { toString(): string }[]) => values.map((value) => value.toString());

test("simple moving average returns the mean of each complete window", () => {
  const values = decimals(["10", "11", "13", "16"]);
  assert.deepEqual(texts(simpleMovingAverage(values, 3)), [
    "11.33333333333333333333333333",
    "13.33333333333333333333333333",
  ]);
});

test("simple moving average is empty when the series is shorter than the window", () => {
  assert.deepEqual(simpleMovingAverage(decimals(["10"]), 3), []);
});

test("a window must be positive", () => {
  assert.throws(() => simpleMovingAverage(decimals(["10"]), 0), /window must be positive/);
  assert.throws(() => exponentialMovingAverage(decimals(["10"]), -1), /window must be positive/);
});

test("exponential moving average is seeded with the first complete window", () => {
  const values = decimals(["10", "12", "14", "16"]);
  assert.deepEqual(texts(exponentialMovingAverage(values, 3)), ["12", "14"]);
});

test("relative strength index uses Wilder smoothing", () => {
  const values = decimals(["1", "2", "3", "2", "2"]);
  assert.deepEqual(texts(relativeStrengthIndex(values, 3)), [
    "66.66666666666666666666666667",
    "66.66666666666666666666666667",
  ]);
});

test("relative strength index is 50 when there are no gains and no losses", () => {
  assert.deepEqual(texts(relativeStrengthIndex(decimals(["5", "5", "5", "5"]), 2)), ["50", "50"]);
});

test("MACD returns the line, the signal and the histogram", () => {
  const result = movingAverageConvergenceDivergence(decimals(["1", "2", "3", "4", "5", "6"]), 2, 3, 2);
  assert.deepEqual(texts(result.macd), ["0.5", "0.5", "0.5", "0.5"]);
  assert.deepEqual(texts(result.signal), ["0.5", "0.5", "0.5"]);
  assert.deepEqual(texts(result.histogram), ["0", "0", "0"]);
});

test("MACD needs the fast window to be shorter than the slow one", () => {
  assert.throws(() => movingAverageConvergenceDivergence(decimals(["1", "2"]), 3, 3, 2), /fast_window/);
});

test("average true range uses the previous close", () => {
  const highs = decimals(["10", "12", "13", "14"]);
  const lows = decimals(["8", "9", "10", "11"]);
  const closes = decimals(["9", "11", "12", "13"]);
  assert.deepEqual(texts(averageTrueRange(highs, lows, closes, 2)), ["3", "3"]);
});

test("average true range rejects series of different lengths", () => {
  assert.throws(() => averageTrueRange(decimals(["1"]), decimals(["1", "2"]), decimals(["1"]), 1), /equal length/);
});

test("pivot points return the classic levels", () => {
  assert.deepEqual(pivotPoints(decimals(["10"]), decimals(["4"]), decimals(["7"])).map((row) => texts(row)), [
    ["7", "4", "10", "13", "1"],
  ]);
});
