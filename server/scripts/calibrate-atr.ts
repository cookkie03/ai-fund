/**
 * Suggest the ATR distances of stop, target, trailing stop and price alerts from 1h bars. Changes no setting.
 *
 *     npm run calibrate-atr -- bars.json
 *
 * The file maps each ticker to its closed 1h bars, about two years, oldest first:
 * {"AAPL": [["2024-12-23T14:30:00Z", open, high, low, close, volume], ...]}
 * Rules and limits: docs/research/alerts-and-atr-calibration.md, "Calibrating `k`".
 */
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { z } from "zod";

import { averageTrueRange } from "../src/analysis/indicators.ts";
import { Decimal, dec } from "../src/decimal.ts";
import { DraftNotViable, buildOrderDraft, defaultKEntry, type OrderDraft } from "../src/execution/order-draft.ts";
import { nextTrailingStop, type TrailingState } from "../src/execution/trailing.ts";

const ATR_WINDOW = 14;
const CHOICE_SHARE = 0.7; // the values are chosen on the first 70% of the period
const MIN_RISK_REWARD = dec("1.5"); // limit of the Risk Gate
const MIN_TRADES = 30; // with fewer trades the average is mostly luck
const ENTRY_WAIT_BARS = 7; // one session of 1h bars: an entry not filled ends at the next check of its ticker
const ALERT_KS = ["1.5", "2", "2.5", "3"];
const STEP = 0.5;
const HEADER = "k_stop   k_tp trail_start trail_distance  trades average_R drawdown_R stop_exits";

export type Bar = {
  time: number; // milliseconds since 1970
  offset: number; // minutes from UTC as written in the file: it decides the day of the bar
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  // The same prices as numbers, for the comparisons made millions of times: they keep the order of the prices.
  openValue: number;
  highValue: number;
  lowValue: number;
  closeValue: number;
};

/** One point of the grid; every value is a multiple of ATR, written as the table prints it. */
export type Distances = { stop: string; target: string; trailStart: string; trailDistance: string };

export type Trade = { closed: number; result: Decimal; byStop: boolean }; // result in R, costs included

export type Summary = { trades: number; average: number; drawdown: number; stopShare: number };

export type Result = { k: Distances; summary: Summary };

/** Values from first to last, 0.5 apart: `steps("1", "2")` is 1, 1.5, 2.0. */
export function steps(first: string, last: string): string[] {
  const values = [first];
  for (let value = Number(first) + STEP; value <= Number(last); value += STEP) values.push(value.toFixed(1));
  return values;
}

export const GRID: Distances[] = steps("1.5", "4").flatMap((stop) =>
  steps("2", "6")
    .filter((target) => dec(target).div(stop).gte(MIN_RISK_REWARD))
    .flatMap((target) =>
      steps("1", "3").flatMap((trailStart) =>
        steps("1", "3").map((trailDistance) => ({ stop, target, trailStart, trailDistance })),
      ),
    ),
);

/** The same key for the same numbers, however they are written. */
export function gridKey(k: Distances): string {
  return [k.stop, k.target, k.trailStart, k.trailDistance].map(Number).join(" ");
}

/** A bar from its time and four prices; the time needs a time zone. */
export function toBar(time: string, prices: (number | string)[]): Bar {
  const zone = /[T ].*?(?:Z|([+-])(\d\d)(?::?(\d\d))?)$/.exec(time);
  if (!zone) throw new Error(`${time}: the time has no time zone`);
  const milliseconds = new Date(time).getTime();
  if (Number.isNaN(milliseconds)) throw new Error(`${time}: unreadable time`);
  const offset = (zone[1] === "-" ? -1 : 1) * (Number(zone[2] ?? 0) * 60 + Number(zone[3] ?? 0));
  const [open, high, low, close] = prices.map((price) => dec(price)) as [Decimal, Decimal, Decimal, Decimal];
  return {
    time: milliseconds, offset, open, high, low, close,
    openValue: open.toNumber(), highValue: high.toNumber(), lowValue: low.toNumber(), closeValue: close.toNumber(),
  };
}

const price = z.union([z.number(), z.string()]);
const barsFile = z.record(z.string(), z.array(z.tuple([z.string(), price, price, price, price], z.unknown())));

/** Read and check the bars. Impossible prices, rare in vendor data, are skipped and counted; the rest is an error. */
export function readBars(path: string): Map<string, Bar[]> {
  const barsByTicker = new Map<string, Bar[]>();
  const file = barsFile.parse(JSON.parse(readFileSync(path, "utf8")));
  for (const [ticker, rows] of Object.entries(file)) {
    const bars: Bar[] = [];
    let skipped = 0;
    for (const [time, open, high, low, close] of rows) {
      let bar: Bar;
      try {
        bar = toBar(time, [open, high, low, close]);
      } catch (error) {
        throw new Error(`${ticker} ${(error as Error).message}`, { cause: error });
      }
      const possible =
        bar.low.gt(0) && bar.low.lte(Decimal.min(bar.open, bar.close)) &&
        Decimal.max(bar.open, bar.close).lte(bar.high);
      if (!possible) {
        skipped += 1;
        continue;
      }
      if (bars.length > 0 && bar.time <= bars.at(-1)!.time) {
        throw new Error(`${ticker} ${time}: bars must go from the oldest to the newest`);
      }
      bars.push(bar);
    }
    barsByTicker.set(ticker, bars);
    if (skipped > 0) console.log(`${ticker}: ${skipped} of ${rows.length} bars skipped, impossible prices`);
  }
  if (![...barsByTicker.values()].some((bars) => bars.length > 0)) throw new Error(`No bars in ${path}`);
  return barsByTicker;
}

/** ATR(14) known at the close of each bar; null while there are too few bars. */
function atrByBar(bars: Bar[]): (Decimal | null)[] {
  const values = averageTrueRange(
    bars.map((bar) => bar.high), bars.map((bar) => bar.low), bars.map((bar) => bar.close), ATR_WINDOW,
  );
  return [...Array<null>(bars.length - values.length).fill(null), ...values];
}

/** The buy the office would prepare at the close of a bar, or null when it cannot be made. */
function draftAt(ticker: string, bar: Bar, atr: Decimal | null, k: Distances, kEntry: Decimal): OrderDraft | null {
  if (atr === null || atr.isZero()) return null;
  try {
    // The result is measured in R, so the amount of money only has to be large enough for one share.
    return buildOrderDraft({
      symbol: ticker, side: "buy", currentPrice: bar.close, atr, equity: "100000000",
      riskFraction: "0.01", kEntry, kStop: k.stop, kTp: k.target,
    });
  } catch (error) {
    if (error instanceof DraftNotViable) return null;
    throw error;
  }
}

/** Follow a filled entry to its exit: the exit bar and the trade, or null if the bars end first. */
function walkTrade(
  bars: Bar[], filledAt: number, draft: OrderDraft, atr: Decimal, k: { trailStart: Decimal; trailDistance: Decimal },
  cost: Decimal,
): [number, Trade] | null {
  const entry = draft.entry;
  const takeProfit = draft.takeProfit!.toNumber();
  let state: TrailingState = {
    entry, atr, kTrailAct: k.trailStart, kTrail: k.trailDistance, active: false, highest: entry, stop: draft.stop!,
  };
  let stop = state.stop.toNumber();
  let highest = entry.toNumber();
  for (let index = filledAt; index < bars.length; index++) {
    const bar = bars[index]!;
    let exitPrice: Decimal | null = null;
    const byStop = bar.lowValue <= stop;
    if (byStop) {
      // A bar that opens under the stop sells at its open. The entry bar opened before the entry.
      exitPrice = index > filledAt && bar.openValue < stop ? bar.open : state.stop;
    } else if (bar.highValue >= takeProfit && index > filledAt) {
      // In the entry bar the high may have come before the entry.
      exitPrice = draft.takeProfit!;
    }
    if (exitPrice !== null) {
      const paid = cost.times(entry.plus(exitPrice));
      const result = exitPrice.minus(entry).minus(paid).div(entry.minus(draft.stop!));
      return [index, { closed: bar.time, result, byStop }];
    }
    if (bar.closeValue > highest) {
      // only a new high can move the stop
      state = nextTrailingStop(state, bar.close).state;
      stop = state.stop.toNumber();
      highest = state.highest.toNumber();
    }
  }
  return null;
}

/** The trades of one ticker for each point of the grid, one position at a time as in the office. */
export function simulate(ticker: string, bars: Bar[], grid: Distances[], kEntry: Decimal, cost: Decimal): Trade[][] {
  const atrs = atrByBar(bars);
  const drafts = new Map<string, (OrderDraft | null)[]>(); // the trailing values do not change the draft
  return grid.map((k) => {
    const pair = `${k.stop} ${k.target}`;
    let byBar = drafts.get(pair);
    if (!byBar) drafts.set(pair, (byBar = []));
    const trailing = { trailStart: dec(k.trailStart), trailDistance: dec(k.trailDistance) };
    const trades: Trade[] = [];
    let index = 0;
    while (index < bars.length) {
      let draft = byBar[index];
      if (draft === undefined) draft = byBar[index] = draftAt(ticker, bars[index]!, atrs[index]!, k, kEntry);
      if (draft === null) {
        index += 1;
        continue;
      }
      const entry = draft.entry.toNumber();
      const lastWait = Math.min(index + ENTRY_WAIT_BARS, bars.length - 1);
      let filledAt = index + 1;
      while (filledAt <= lastWait && bars[filledAt]!.lowValue > entry) filledAt += 1;
      if (filledAt > lastWait) {
        index += ENTRY_WAIT_BARS;
        continue;
      }
      const finished = walkTrade(bars, filledAt, draft, atrs[index]!, trailing, cost);
      if (finished === null) break; // still open when the bars end: its result is unknown
      index = finished[0];
      trades.push(finished[1]);
    }
    return trades;
  });
}

/** Sum of numbers that keeps the digits lost along the way, so a tie between two areas stays a tie. */
function preciseSum(values: number[]): number {
  let total = 0;
  let lost = 0;
  for (const value of values) {
    const next = total + value;
    lost += Math.abs(total) >= Math.abs(value) ? total - next + value : value - next + total;
    total = next;
  }
  return total + lost;
}

/** Number of trades, average result, worst drawdown (both in R) and share of exits by stop. */
export function summarize(trades: Trade[]): Summary {
  if (trades.length === 0) return { trades: 0, average: 0, drawdown: 0, stopShare: 0 };
  let total = dec(0);
  let peak = total;
  let drawdown = total;
  for (const trade of [...trades].sort((a, b) => a.closed - b.closed)) {
    total = total.plus(trade.result);
    peak = Decimal.max(peak, total);
    drawdown = Decimal.max(drawdown, peak.minus(total));
  }
  const byStop = trades.filter((trade) => trade.byStop).length;
  return {
    trades: trades.length,
    average: total.div(trades.length).toNumber(),
    drawdown: drawdown.toNumber(),
    stopShare: byStop / trades.length,
  };
}

/** The points of the grid one step away from k on a single value. */
export function neighbours(k: Distances, results: Map<string, Result>): Result[] {
  const found: Result[] = [];
  for (const name of ["stop", "target", "trailStart", "trailDistance"] as const) {
    for (const near of [Number(k[name]) - STEP, Number(k[name]) + STEP]) {
      const other = results.get(gridKey({ ...k, [name]: String(near) }));
      if (other) found.push(other);
    }
  }
  return found;
}

/** The centre of the best stable area: it and all its neighbours earn, and their average is the highest. */
export function choose(results: Map<string, Result>): Distances | null {
  let best: Distances | null = null;
  let bestAverage = 0;
  for (const result of results.values()) {
    const area = [result, ...neighbours(result.k, results)];
    if (area.some(({ summary }) => summary.average <= 0 || summary.trades < MIN_TRADES)) continue;
    const average = preciseSum(area.map(({ summary }) => summary.average)) / area.length;
    if (average > bestAverage) [best, bestAverage] = [result.k, average];
  }
  return best;
}

/** Alerts a week for each atr_k, with the rule of the price alert job: move from the previous session's close. */
export function alertsPerWeek(bars: Bar[], cooldownHours: number): Map<string, number> {
  const thresholds = ALERT_KS.map((k) => ({ k, factor: dec(k), count: 0, last: null as number | null }));
  const atrs = atrByBar(bars);
  /** The local date of a bar. */
  const day = (bar: Bar) => new Date(bar.time + bar.offset * 60_000).toISOString().slice(0, 10);
  let reference: Decimal | null = null;
  for (let index = 1; index < bars.length; index++) {
    const bar = bars[index]!;
    const previous = bars[index - 1]!;
    if (day(bar) !== day(previous)) reference = previous.close;
    const atr = atrs[index]!;
    if (reference === null || atr === null || atr.isZero()) continue;
    const move = bar.close.minus(reference).abs();
    for (const threshold of thresholds) {
      if (move.lt(threshold.factor.times(atr))) continue;
      if (threshold.last === null || (bar.time - threshold.last) / 1000 >= cooldownHours * 3600) {
        threshold.count += 1;
        threshold.last = bar.time;
      }
    }
  }
  const weeks = bars.length > 1 ? (bars.at(-1)!.time - bars[0]!.time) / 1000 / (7 * 24 * 3600) : 0;
  return new Map(thresholds.map(({ k, count }) => [k, weeks ? count / weeks : 0]));
}

/** A number with fixed decimals, a half rounded to even: toFixed would round 0.25 to 0.3 instead of 0.2. */
function fixed(value: number, decimals: number): string {
  // 100 decimals are the exact value of the number; Decimal then rounds that.
  return new Decimal(value.toFixed(100)).toFixed(decimals, Decimal.ROUND_HALF_EVEN);
}

/** One line of the result table. */
export function row(k: Distances, result: Summary): string {
  const average = fixed(result.average, 3);
  return [
    k.stop.padStart(6), k.target.padStart(6), k.trailStart.padStart(11), k.trailDistance.padStart(14),
    String(result.trades).padStart(7), (average.startsWith("-") ? average : `+${average}`).padStart(9),
    fixed(result.drawdown, 1).padStart(10), `${fixed(result.stopShare * 100, 0)}%`.padStart(9),
  ].join(" ");
}

// Worker threads: a Decimal cannot be sent between threads, so bars and results travel as plain values.

type Job = {
  ticker: string;
  bars: [string, number, string, string, string, string][];
  grid: Distances[];
  kEntry: string;
  cost: string;
};

/** Simulates one ticker inside a worker; decimals travel as text. */
function runJob(job: Job) {
  const bars = job.bars.map(([time, offset, ...prices]) => ({ ...toBar(time, prices), offset }));
  return simulate(job.ticker, bars, job.grid, dec(job.kEntry), dec(job.cost)).map((trades) =>
    trades.map((trade) => ({ ...trade, result: trade.result.toString() })),
  );
}

/** Runs a job in a new worker thread. */
function inWorker(job: Job): Promise<ReturnType<typeof runJob>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: job });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`${job.ticker}: the simulation stopped with code ${code}`)));
  });
}

/** Simulate every ticker, one thread each, and summarize every point of the grid. */
export async function simulateAll(
  barsByTicker: Map<string, Bar[]>, grid: Distances[], kEntry: Decimal, cost: Decimal,
): Promise<Map<string, Result>> {
  const jobs: Job[] = [...barsByTicker].map(([ticker, bars]) => ({
    ticker,
    bars: bars.map((bar) => [
      new Date(bar.time).toISOString(), bar.offset,
      bar.open.toString(), bar.high.toString(), bar.low.toString(), bar.close.toString(),
    ]),
    grid,
    kEntry: kEntry.toString(),
    cost: cost.toString(),
  }));
  const perTicker: ReturnType<typeof runJob>[] = [];
  let next = 0;
  /** Takes the next job until none is left: one of these runs for each processor. */
  const takeJobs = async () => {
    while (next < jobs.length) {
      const position = next++;
      perTicker[position] = await inWorker(jobs[position]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), jobs.length) }, takeJobs));
  return new Map(
    grid.map((k, position) => {
      const trades = perTicker.flatMap((results) =>
        results[position]!.map((trade) => ({ ...trade, result: dec(trade.result) })),
      );
      return [gridKey(k), { k, summary: summarize(trades) }];
    }),
  );
}

const USAGE = `usage: calibrate-atr [-h] [--k-entry K] [--cost-bps BPS] [--cooldown-hours HOURS] [--rows ROWS] bars

Suggest the ATR distances of stop, target, trailing stop and price alerts from 1h bars. Changes no setting.

  bars                    JSON file with the 1h bars:
                          {"AAPL": [["2024-12-23T14:30:00Z", open, high, low, close, volume], ...]}
  --k-entry K             entry distance (default 0.60)
  --cost-bps BPS          spread and slippage for each side, in hundredths of a percent (default 5)
  --cooldown-hours HOURS  pause between alerts (default 3)
  --rows ROWS             rows of the table, best average first (default 20)`;

/** Print the report for the command line `args`; `grid` is replaced only by tests. */
export async function main(args: string[], grid: Distances[] = GRID): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "k-entry": { type: "string" },
      "cost-bps": { type: "string", default: "5" },
      "cooldown-hours": { type: "string", default: "3" },
      rows: { type: "string", default: "20" },
    },
  });
  if (values.help) return console.log(USAGE);
  const [path, ...extra] = positionals;
  if (path === undefined || extra.length > 0) throw new Error(`Give exactly one file of bars\n\n${USAGE}`);
  const kEntry = values["k-entry"] === undefined ? defaultKEntry("0.5") : dec(values["k-entry"]);
  const cost = dec(values["cost-bps"]).div(10_000);
  const cooldownHours = dec(values["cooldown-hours"]).toNumber();
  const rows = z.coerce.number().int().parse(values.rows);

  const barsByTicker = readBars(path);
  const withBars = [...barsByTicker.values()].filter((bars) => bars.length > 0);
  const first = withBars.map((bars) => bars[0]!).reduce((a, b) => (b.time < a.time ? b : a));
  const last = withBars.map((bars) => bars.at(-1)!).reduce((a, b) => (b.time > a.time ? b : a));
  // Rounded to the microsecond, so a bar exactly on the boundary falls on the checking side.
  const split = Math.round(first.time * 1000 + (last.time - first.time) * 1000 * CHOICE_SHARE) / 1000;
  /** The bars of every ticker that pass the filter. */
  const part = (keep: (bar: Bar) => boolean) =>
    new Map([...barsByTicker].map(([ticker, bars]) => [ticker, bars.filter(keep)]));
  /** The local date of a moment. */
  const day = (time: number, offset: number) => new Date(time + offset * 60_000).toISOString().slice(0, 10);
  const splitDay = day(split, first.offset);

  const results = await simulateAll(part((bar) => bar.time < split), grid, kEntry, cost);
  console.log(
    `${barsByTicker.size} tickers, ${grid.length} combinations, ` +
      `values chosen on ${day(first.time, first.offset)} - ${splitDay}`,
  );
  console.log(HEADER);
  const best = [...results.values()].sort((a, b) => b.summary.average - a.summary.average).slice(0, rows);
  for (const { k, summary } of best) console.log(row(k, summary));

  const chosen = choose(results);
  if (chosen === null) {
    console.log("\nNo stable area earns: keep the current values. The entries have no edge and changing k will not help.");
  } else {
    const check = await simulateAll(part((bar) => bar.time >= split), [chosen], kEntry, cost);
    const confirmed = check.get(gridKey(chosen))!.summary;
    console.log(`\nCentre of the best stable area, then the same values on ${splitDay} - ${day(last.time, last.offset)}:`);
    console.log(HEADER);
    console.log(row(chosen, results.get(gridKey(chosen))!.summary));
    console.log(row(chosen, confirmed));
    if (confirmed.average > 0) {
      console.log(
        `\nSuggested: k_stop ${chosen.stop}, k_tp ${chosen.target}, ` +
          `trailing start ${chosen.trailStart}, trailing distance ${chosen.trailDistance}` +
          "\nThey are multiples of the 1h ATR: do not apply them while order drafts use the daily ATR.",
      );
    } else {
      console.log("\nThe last part of the period does not confirm them: keep the current values.");
    }
  }

  console.log("\nPrice-move alerts per week. Choose the atr_k that fits the analysis budget.");
  console.log("ticker   " + ALERT_KS.map((k) => `k=${k}`.padStart(8)).join(""));
  for (const [ticker, bars] of barsByTicker) {
    const weekly = alertsPerWeek(bars, cooldownHours);
    console.log(ticker.padEnd(9) + ALERT_KS.map((k) => fixed(weekly.get(k)!, 2).padStart(8)).join(""));
  }
}

if (!isMainThread) parentPort!.postMessage(runJob(workerData as Job));
else if (import.meta.main) await main(process.argv.slice(2));
