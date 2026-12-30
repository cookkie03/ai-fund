import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { Decimal, dec } from "../../src/decimal.ts";
import {
  GRID, alertsPerWeek, choose, gridKey, main, neighbours, readBars, simulate, summarize, toBar,
  type Bar, type Distances, type Result, type Summary,
} from "../../scripts/calibrate-atr.ts";

const START = Date.parse("2025-01-06T14:30:00Z");
const HOUR = 3_600_000;
const K: Distances = { stop: "2.0", target: "3.0", trailStart: "3.0", trailDistance: "3.0" };
const NO_COST = dec(0);
const folder = mkdtempSync(join(tmpdir(), "calibrate-"));
after(() => rmSync(folder, { recursive: true }));

type Prices = [number, number, number, number];

/** The time this many hours after the start. */
const at = (hours: number) => new Date(START + hours * HOUR).toISOString();
/** A test price bar. */
const bar = (index: number, ...prices: Prices): Bar => toBar(at(index), prices);
/** Bars at 100 with a range of 2, so ATR is 2. */
const flat = (count: number): Bar[] => Array.from({ length: count }, (_, index) => bar(index, 100, 101, 99, 100));

/** Trades when these bars follow 15 flat ones. The buy is drafted at 100: stop 96, target 106. */
function tradesAfter(later: Prices[], k: Distances = K, cost: Decimal = NO_COST) {
  const bars = [...flat(15), ...later.map((prices, index) => bar(15 + index, ...prices))];
  return simulate("AAPL", bars, [k], dec(0), cost)[0]!.map((trade) => [trade.result.toString(), trade.byStop]);
}

test("exits are found bar by bar", () => {
  const cases: [string, Prices[], [string, boolean][]][] = [
    ["the target pays target over stop", [[100, 101, 99, 100], [100, 107, 100, 106]], [["1.5", false]]],
    ["the stop comes first when one bar touches both", [[100, 101, 99, 100], [100, 107, 95, 100]], [["-1", true]]],
    ["a bar opening under the stop sells at its open", [[100, 101, 99, 100], [92, 93, 91, 92]], [["-2", true]]],
    ["the high of the entry bar does not reach the target", [[100, 107, 99, 100]], []],
  ];
  for (const [name, later, expected] of cases) assert.deepEqual(tradesAfter(later), expected, name);
});

test("costs are paid on both sides", () => {
  const trades = tradesAfter([[100, 101, 99, 100], [100, 107, 100, 106]], K, dec("0.01"));
  assert.equal(trades[0]![0], dec(6).minus("2.06").div(4).toString());
});

test("the trailing stop follows the close", () => {
  // The close at 105 passes 100 + 1·ATR: the stop rises to 105 - 1·ATR = 103.
  const k = { ...K, trailStart: "1", trailDistance: "1" };
  const trades = tradesAfter([[100, 101, 99, 100], [100, 105, 100, 105], [105, 105, 102, 102]], k);
  assert.deepEqual(trades, [["0.75", true]]);
});

test("an entry never reached makes no trade", () => {
  const bars = [...flat(15), ...[15, 16, 17, 18, 19].map((index) => bar(index, 110, 111, 109, 110))];
  assert.deepEqual(simulate("AAPL", bars, [K], dec(1), NO_COST), [[]]);
});

test("the grid keeps the risk/reward limit of the Risk Gate", () => {
  assert.ok(GRID.every((k) => Number(k.target) / Number(k.stop) >= 1.5));
  const keys = new Set(GRID.map(gridKey));
  assert.ok(keys.has(gridKey(K)));
  assert.ok(!keys.has(gridKey({ ...K, target: "2.5" })));
});

test("the summary measures the worst drawdown in order of time", () => {
  const trades = [1, -1, -1, 2].map((result, day) => ({ closed: day, result: dec(result), byStop: result < 0 }));
  assert.deepEqual(summarize(trades.reverse()), { trades: 4, average: 0.25, drawdown: 2, stopShare: 0.5 });
});

/** Results of the whole grid, all with the same summary. */
function resultsWith(summary: Summary): Map<string, Result> {
  return new Map(GRID.map((k) => [gridKey(k), { k, summary }]));
}

test("the choice is a stable area, not the best single point", () => {
  const results = resultsWith({ trades: 100, average: 0.1, drawdown: 1, stopShare: 0.5 });
  /** Adds a calibration result for one set of distances. */
  const set = (k: Distances, average: number) =>
    results.set(gridKey(k), { k, summary: { trades: 100, average, drawdown: 1, stopShare: 0.5 } });
  const lonely = { stop: "2.0", target: "5.0", trailStart: "2.0", trailDistance: "2.0" };
  set(lonely, 9);
  set({ ...lonely, target: "5.5" }, -0.1);
  set({ stop: "1.5", target: "3.0", trailStart: "1", trailDistance: "1" }, 0.5);

  const chosen = choose(results)!;

  assert.notEqual(gridKey(chosen), gridKey(lonely));
  assert.ok(neighbours(chosen, results).every(({ summary }) => summary.average > 0));
});

test("nothing is chosen when no area earns or the trades are too few", () => {
  assert.equal(choose(resultsWith({ trades: 100, average: -0.1, drawdown: 1, stopShare: 0.5 })), null);
  assert.equal(choose(resultsWith({ trades: 5, average: 0.5, drawdown: 1, stopShare: 0.5 })), null);
});

test("alerts count moves from the previous session's close", () => {
  const first = Array.from({ length: 9 }, (_, index) => bar(index, 100, 101, 99, 100));
  const second = Array.from({ length: 9 }, (_, index) => bar(24 + index, 100, 101, 99, 100));
  const later: [number, Prices][] = [
    [15, [100, 105.5, 100, 105]], [16, [105, 106, 104, 105]], [20, [105, 106, 104, 105]],
  ];
  const third = later.map(([hours, prices]) => bar(6 * 24 + hours, ...prices));
  const bars = [...first, ...second, ...third];
  const weeks = (bars.at(-1)!.time - bars[0]!.time) / (7 * 24 * HOUR);

  const weekly = alertsPerWeek(bars, 3);

  // A move of 5 with ATR about 2.2: over 1.5 and 2 ATR, under 2.5. The second bar is in the pause.
  assert.equal(weekly.get("3"), 0);
  assert.equal(weekly.get("1.5"), 2 / weeks);
});

/** Writes data to a JSON file in the test folder. */
function write(name: string, data: unknown): string {
  const path = join(folder, name);
  writeFileSync(path, JSON.stringify(data));
  return path;
}

test("unusable bars are refused", () => {
  const good = ["2025-01-06T14:30:00Z", 1, 1, 1, 1, 1];
  const cases: [unknown[][], RegExp][] = [
    [[["2025-01-06T14:30:00", 1, 1, 1, 1, 1]], /no time zone/],
    [[["2025-01-06", 1, 1, 1, 1, 1]], /no time zone/],
    [[good, good], /from the oldest to the newest/],
    [[], /No bars/],
  ];
  for (const [rows, message] of cases) assert.throws(() => readBars(write("bad.json", { AAPL: rows })), message);
});

test("bars with impossible prices are skipped and counted", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const good = ["2025-01-06T14:30:00Z", 1, 1, 1, 1, 1];
  const lowOverHigh = ["2025-01-06T15:30:00Z", 1, 1, 2, 1, 1];
  const bars = readBars(write("skipped.json", { AAPL: [good, lowOverHigh] }));
  assert.equal(bars.get("AAPL")!.length, 1);
  assert.equal(log.mock.calls[0]!.arguments[0], "AAPL: 1 of 2 bars skipped, impossible prices");
});

/** Run the whole script on a price that moves by `drift` every bar, inside a range of 2. */
async function report(t: TestContext, drift: number): Promise<string> {
  let price = 1000;
  const rows = Array.from({ length: 1500 }, (_, index) => {
    const close = price + drift;
    const row = [at(index), price, Math.max(price, close) + 1, Math.min(price, close) - 1, close, 1000];
    price = close;
    return row;
  });
  const grid = GRID.filter((k) => Number(k.stop) <= 2 && Number(k.target) <= 4 && Number(k.trailStart) <= 2);
  const log = t.mock.method(console, "log", () => {});
  await main([write("drift.json", { AAPL: rows }), "--k-entry", "0.2"], grid);
  const output = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  log.mock.restore();
  return output;
}

test("a rising price suggests values and a falling one does not", async (t) => {
  assert.match(await report(t, 0.4), /Suggested: k_stop/);
  assert.match(await report(t, -0.4), /keep the current values/);
});

// The expected text is what the Python calibration printed for the same file.
test("the command line prints the whole report", () => {
  // A wave on a slow rise, built from whole cents so that every machine writes the same file.
  let cents = 10000;
  let seed = 7;
  const rows = Array.from({ length: 900 }, (_, index) => {
    seed = (seed * 48271) % 2147483647;
    const open = cents;
    cents += (seed % 201) - 97;
    const [high, low] = [Math.max(open, cents) + (seed % 53), Math.min(open, cents) - (seed % 47)];
    return [at(index), open / 100, high / 100, low / 100, cents / 100, 1000];
  });
  const path = write("wave.json", { AAPL: rows });
  const script = new URL("../../scripts/calibrate-atr.ts", import.meta.url).pathname;

  const output = execFileSync(process.execPath, [script, path, "--rows", "3"], { encoding: "utf8" });

  assert.equal(output, EXPECTED);
});

const EXPECTED = `1 tickers, 675 combinations, values chosen on 2025-01-06 - 2025-02-01
k_stop   k_tp trail_start trail_distance  trades average_R drawdown_R stop_exits
   1.5    4.0         2.5            1.5      41    +0.293       12.0       71%
   1.5    4.0         3.0            1.5      37    +0.292       12.0       68%
   1.5    4.0         3.0            2.5      36    +0.236       13.7       67%

Centre of the best stable area, then the same values on 2025-02-01 - 2025-02-13:
k_stop   k_tp trail_start trail_distance  trades average_R drawdown_R stop_exits
   1.5    6.0         2.0            2.5      35    +0.127       11.3       86%
   1.5    6.0         2.0            2.5       9    +0.250        5.6       78%

Suggested: k_stop 1.5, k_tp 6.0, trailing start 2.0, trailing distance 2.5
They are multiples of the 1h ATR: do not apply them while order drafts use the daily ATR.

Price-move alerts per week. Choose the atr_k that fits the analysis budget.
ticker      k=1.5     k=2   k=2.5     k=3
AAPL        29.15   20.18   14.20    8.97
`;
