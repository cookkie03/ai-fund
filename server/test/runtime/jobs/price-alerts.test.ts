import assert from "node:assert/strict";
import { test } from "node:test";
import { priceAlertJob } from "../../../src/runtime/jobs/price-alerts.ts";
import { barEnd, sessionBarCanClose } from "../../../src/runtime/jobs/bar-times.ts";
import { officeSettingsSchema } from "../../../src/config/office-settings.ts";
import { BAR_TIMEFRAMES } from "../../../src/config/defaults.ts";
import { addWatchlist } from "../../../src/storage/office/tickers.ts";
import { jobWorld, priceFeed, type VendorBar } from "./world.ts";

const DAY = 86_400_000;
const NOW = "2026-01-05T15:30:00Z"; // Monday, 10:30 in New York

/** `count` bars, one a day up to `day`, each with a true range of 4, so ATR(14) is about 4. */
function makeBars({ time = "10:00", day = "2026-01-05", count = 20 } = {}): VendorBar[] {
  return Array.from({ length: count }, (_, i) => {
    const open = 100 + 0.5 * i;
    const ts = new Date(Date.parse(`${day}T${time}:00Z`) + (i - count + 1) * DAY).toISOString().replace(".000Z", "Z");
    return { ts, o: open, h: open + 2, l: open - 2, c: open + 1, v: 1000 };
  });
}

/** The bars with some fields of the last one changed. */
function withLast(bars: VendorBar[], change: Partial<VendorBar>): VendorBar[] {
  return [...bars.slice(0, -1), { ...bars.at(-1)!, ...change }];
}

/** An office that watches AAPL, with a vendor whose bars and outages the test controls. */
function world(bars: VendorBar[], now = NOW, watch = true) {
  const vendor = { bars, down: false, requests: 0 };
  const desk = jobWorld({
    now: new Date(now),
    feeds: {
      prices: priceFeed(() => {
        vendor.requests += 1;
        if (vendor.down) throw new Error("vendor unreachable");
        return vendor.bars;
      }),
    },
  });
  if (watch) addWatchlist(desk.db, { ticker: "AAPL" });
  const job = priceAlertJob(desk.context);
  /** Runs the job at a time and returns the alerts queued so far. */
  const run = async (at: string = desk.time.now.toISOString()) => {
    desk.time.now = new Date(at);
    await job.run(desk.time.now);
    return desk.tasks("alert_price");
  };
  return { ...desk, vendor, job, run };
}

/** Records an open trade of AAPL with its levels. */
function openTrade(desk: ReturnType<typeof world>, entry: number, stop: number, target: number | null) {
  const order = desk.db.run(
    "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, created_ts) " +
      "VALUES ('AAPL', 'buy', '{}', 'x', 'approved', 'ord-AAPL', 'filled', ?)", NOW,
  ).id;
  desk.db.run(
    "INSERT INTO trades (ticker, entry_order_id, opened_ts, entry_price, qty, stop_price, target_price) " +
      "VALUES ('AAPL', ?, ?, ?, 10, ?, ?)", order, NOW, entry, stop, target,
  );
}

const CONDITIONS: [string, Partial<VendorBar>, string][] = [
  ["a move of 2 ATR since the previous close", { c: 119 }, "move"],
  ["a volume twice the average of that time of day", { v: 3000 }, "volume 3000 >= 2.0×avg"],
  ["an opening gap of 1 ATR", { o: 116, c: 116, h: 117, l: 114 }, "gap"],
];
for (const [name, change, expected] of CONDITIONS) {
  test(`fires on ${name}`, async () => {
    const [alert, ...others] = await world(withLast(makeBars(), change)).run();
    assert.deepEqual(others, []);
    assert.equal(alert!.agent, "portfolio_manager");
    assert.ok(alert!.reason.includes(expected), alert!.reason);
  });
}

test("fires near the stop of the open trade, also without a watchlist", async () => {
  const desk = world(withLast(makeBars(), { c: 102.5 }), NOW, false);
  openTrade(desk, 100, 102, 120);
  const [alert] = await desk.run();
  assert.match(alert!.reason, /price 102\.50 within 0\.5·ATR of a thesis level/);
});

test("tickers held at the broker are followed", async () => {
  const desk = world(withLast(makeBars(), { c: 119 }), NOW, false);
  desk.broker.positions = [{ symbol: "aapl" } as (typeof desk.broker.positions)[number]];
  assert.equal((await desk.run()).length, 1);
});

test("an unreadable broker does not stop the other tickers", async () => {
  const desk = world(withLast(makeBars(), { c: 119 }));
  desk.broker.getPositions = async () => {
    throw new Error("broker down");
  };
  assert.equal((await desk.run()).length, 1);
});

const DEFERRED: [string, [string, number | null][], boolean, number][] = [
  ["the price is near", [["deferred", 102]], false, 1],
  ["the price is far", [["deferred", 90]], false, 0],
  ["no entry: blocked by the Risk Gate, or a sell", [["deferred", null]], false, 0],
  ["a newer proposal replaces it", [["deferred", 102], ["rejected", null]], false, 0],
  ["bought meanwhile: the levels of the trade count", [["deferred", 102]], true, 0],
];
for (const [name, proposals, bought, expected] of DEFERRED) {
  test(`near the entry of a deferred buy: ${name}`, async () => {
    const desk = world(withLast(makeBars(), { c: 102.5 }));
    desk.office.settings.alerts.price.atr_k = 50; // only the levels matter here
    if (bought) openTrade(desk, 80, 70, 150);
    for (const [status, entry] of proposals) {
      desk.db.run(
        "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, proposed_entry) " +
          "VALUES ('AAPL', 'ticker:AAPL', ?, 'buy', 0.5, ?, 'Trend', ?)", status, NOW, entry,
      );
    }
    const alerts = await desk.run();
    assert.equal(alerts.length, expected);
    for (const alert of alerts) assert.match(alert.reason, /the entry of the buy you deferred/);
  });
}

test("several conditions make one alert, with its data and event", async () => {
  const desk = world(withLast(makeBars(), { c: 119, v: 3000, o: 116 }));
  const alerts = await desk.run();
  assert.equal(alerts.length, 1);
  for (const word of ["move", "volume", "gap"]) assert.ok(alerts[0]!.reason.includes(word));
  assert.equal(alerts[0]!.when_ts, NOW);
  assert.equal(JSON.parse(alerts[0]!.data_json).price, 119);
  assert.deepEqual(desk.column("SELECT actor FROM events WHERE type = 'task.enqueued'"), ["scheduler"]);
});

test("the cooldown lasts the configured hours and survives a restart", async () => {
  const desk = world(withLast(makeBars({ time: "14:30" }), { c: 119 }));
  const counts = [];
  for (const hours of [0, 1, 2, 4]) {
    desk.time.now = new Date(Date.parse(NOW) + hours * 3_600_000);
    await priceAlertJob(desk.context).run(desk.time.now); // a new job each time
    counts.push(desk.tasks("alert_price").length);
  }
  assert.deepEqual(counts, [1, 1, 1, 2]);
});

test("nothing is asked on a weekend", async () => {
  const desk = world(withLast(makeBars(), { c: 119 }));
  assert.deepEqual(await desk.run("2026-01-04T15:30:00Z"), []);
  assert.equal(desk.vendor.requests, 0);
});

test("disabled price alerts queue nothing", async () => {
  const desk = world(withLast(makeBars(), { c: 119 }));
  desk.office.settings.alerts.price.enabled = false;
  assert.deepEqual(await desk.run(), []);
});

test("the bar still forming is ignored until it closes", async () => {
  const bars = makeBars({ time: "14:30" });
  const desk = world([...bars, { ...bars.at(-1)!, ts: "2026-01-05T15:30:00Z", c: 200, v: 9000 }]);
  assert.deepEqual(await desk.run(), []);
  assert.equal((await desk.run("2026-01-05T16:30:00Z")).length, 1);
});

test("the last bar of the session is checked just after the close", async () => {
  const desk = world(withLast(makeBars({ time: "20:30" }), { c: 119 }), "2026-01-05T21:00:05Z");
  assert.equal((await desk.run()).length, 1);
});

test("a slow slide counts: the move is from the previous session's close", async () => {
  const bars = makeBars({ time: "20:30", day: "2026-01-02" });
  let close = bars.at(-1)!.c;
  for (const hour of [14, 15, 16, 17]) {
    bars.push({ ts: `2026-01-05T${hour}:30:00Z`, o: close, h: close + 1, l: close - 4, c: close - 3, v: 1000 });
    close -= 3;
  }
  const [alert, ...others] = await world(bars, "2026-01-05T18:30:00Z").run();
  assert.deepEqual(others, []);
  assert.match(alert!.reason, /move 12\.00/);
});

test("bars that could not be refreshed raise no alert, and the job recovers", async () => {
  const desk = world(makeBars({ time: "14:30" }));
  assert.deepEqual(await desk.run(), []);
  assert.equal(desk.vendor.requests, 1);

  desk.vendor.bars = [...desk.vendor.bars, { ...desk.vendor.bars.at(-1)!, ts: "2026-01-05T15:30:00Z", c: 119 }];
  desk.vendor.down = true;
  assert.deepEqual(await desk.run("2026-01-05T16:30:00Z"), []);

  desk.vendor.down = false;
  assert.equal((await desk.run("2026-01-05T17:30:00Z")).length, 1);
});

/** The next `count` runs of the job after a run at `from`, asked a minute after it. */
async function nextRuns(from: string, timeframe: keyof typeof BAR_TIMEFRAMES, count: number): Promise<string[]> {
  const desk = world([], from);
  desk.office.settings.market.bar_timeframe = timeframe;
  desk.office.settings.alerts.price.enabled = false;
  await desk.job.run(new Date(from));
  const asked = new Date(Date.parse(from) + 60_000);
  const runs = [];
  for (let i = 0; i < count; i += 1) {
    const next = desk.job.nextRun(asked)!;
    runs.push(next.toISOString().slice(0, 16));
    await desk.job.run(next);
  }
  return runs;
}

test("1h bars close at 10:30 ... 15:30 and 16:00 New York", async () => {
  assert.deepEqual(await nextRuns("2026-01-05T14:47:00Z", "1h", 9), [
    ...["15:30", "16:30", "17:30", "18:30", "19:30", "20:30", "21:00"].map((time) => `2026-01-05T${time}`),
    "2026-01-06T15:30", "2026-01-06T16:30",
  ]);
});

const TIMEFRAMES: [keyof typeof BAR_TIMEFRAMES, string, string[]][] = [
  ["30m", "2026-01-05T14:47:00Z", ["2026-01-05T15:00"]],
  ["1d", "2026-01-09T21:00:00Z", ["2026-01-12T21:00"]], // the weekend is skipped
  ["1w", "2026-01-05T15:00:00Z", ["2026-01-09T21:00", "2026-01-16T21:00"]], // once, at Friday's close
];
for (const [timeframe, from, expected] of TIMEFRAMES) {
  test(`${timeframe} bars follow the configured size`, async () => {
    assert.deepEqual(await nextRuns(from, timeframe, expected.length), expected);
  });
}

test("a job that never ran is due now", () => {
  assert.equal(world([]).job.nextRun(new Date(NOW))!.toISOString(), new Date(NOW).toISOString());
});

test("a weekly bar is complete only after Friday, and the session is New York's", () => {
  const { schedule } = officeSettingsSchema.parse({});
  assert.equal(barEnd("2026-01-05T00:00:00Z", schedule, BAR_TIMEFRAMES["1w"]).toISOString(), "2026-01-09T21:00:00.000Z");
  assert.equal(sessionBarCanClose(new Date("2026-01-05T10:30:00Z"), schedule), false); // 05:30 New York
  assert.equal(sessionBarCanClose(new Date(NOW), schedule), true);
});
