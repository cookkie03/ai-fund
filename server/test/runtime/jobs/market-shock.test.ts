import assert from "node:assert/strict";
import { test } from "node:test";
import { marketShockJob } from "../../../src/runtime/jobs/market-shock.ts";
import { listInbox } from "../../../src/storage/office/versions.ts";
import { jobWorld, priceFeed, type VendorBar } from "./world.ts";

const HOUR = 3_600_000;
const MONDAY = "2026-12-07";
const TUESDAY = "2026-12-08";

/** A New York winter time, in UTC. */
function newYork(hour: number, minute = 0, day = TUESDAY): Date {
  return new Date(Date.parse(`${day}T00:00:00Z`) + (hour + 5) * HOUR + minute * 60_000);
}

/** A flat bar at one price. */
function flat(ts: Date, close: number): VendorBar {
  return { ts: ts.toISOString().replace(".000Z", "Z"), o: close, h: close, l: close, c: close, v: 1 };
}

/** One account whose vendor closed yesterday at 100 for both funds. */
function world() {
  const vendor = {
    price: { SPY: 100, TLT: 100 } as Record<string, number>,
    previousClose: 100 as number | null,
    lastBar: newYork(10, 30),
    error: null as Error | null,
  };
  const desk = jobWorld({
    now: newYork(11, 30),
    feeds: {
      prices: priceFeed((symbol, interval) => {
        if (vendor.error) throw vendor.error;
        if (interval === "1d") {
          const closed = vendor.previousClose ? [flat(new Date(`${MONDAY}T00:00:00Z`), vendor.previousClose)] : [];
          return [flat(new Date("2026-12-04T00:00:00Z"), 50), ...closed];
        }
        // The last hourly bar of Monday differs a little from the official close, as it does at Yahoo.
        return [flat(newYork(15, 30, MONDAY), 99), flat(vendor.lastBar, vendor.price[symbol]!)];
      }),
    },
  });
  const job = marketShockJob(desk.context);
  /** Sets prices and runs the check. */
  const check = async (prices: Record<string, number> = {}) => {
    Object.assign(vendor.price, prices);
    await job.run(desk.time.now);
  };
  /** Moves the clock and the last bar one hour on. */
  const later = () => {
    desk.time.now = new Date(desk.time.now.getTime() + HOUR);
    vendor.lastBar = new Date(vendor.lastBar.getTime() + HOUR);
  };
  /** The queued alerts with their data. */
  const alerts = () => desk.tasks("alert_market").map((row) => ({ ...row, ...JSON.parse(row.data_json) }));
  /** The errors shown in the inbox. */
  const problems = () => listInbox(desk.db).filter((item) => item.kind === "error").map((item) => item.text);
  return { ...desk, vendor, job, check, later, alerts, problems };
}

const LIMITS: [string, number, boolean][] = [
  ["SPY", 101.99, false], ["SPY", 102, true], ["SPY", 98.01, false], ["SPY", 98, true],
  ["TLT", 101.49, false], ["TLT", 101.5, true], ["TLT", 98.51, false], ["TLT", 98.5, true],
];
for (const [fund, price, wakes] of LIMITS) {
  test(`${fund} at ${price} ${wakes ? "wakes" : "does not wake"} the Market Analyst`, async () => {
    const desk = world();
    await desk.check({ [fund]: price });
    assert.deepEqual(
      desk.alerts().map((a) => [a.agent, a.chat, a.fund]), wakes ? [["market_analyst", "Macro", fund]] : [],
    );
    assert.deepEqual(desk.problems(), []);
  });
}

test("once a day, then again only if the move doubles", async () => {
  const desk = world();
  const counts = [];
  for (const price of [97.9, 97, 103, 96, 90]) {
    await desk.check({ SPY: price });
    counts.push(desk.alerts().length);
    desk.later();
  }
  assert.deepEqual(counts, [1, 1, 1, 2, 2]);
  assert.equal(desk.alerts()[0]!.reason, "Market shock: SPY -2.1% from the previous close");
});

test("a doubled move at first sight is one run", async () => {
  const desk = world();
  await desk.check({ TLT: 96.9 });
  desk.later();
  await desk.check({ TLT: 98 });
  assert.equal(desk.alerts().length, 1);
});

test("each fund has its own limit, also after a restart", async () => {
  const desk = world();
  await desk.check({ SPY: 97, TLT: 98 });
  assert.deepEqual(desk.alerts().map((a) => a.fund), ["SPY", "TLT"]);
  desk.later();
  await marketShockJob(desk.context).run(desk.time.now);
  assert.equal(desk.alerts().length, 2);
});

test("a missing previous close is replaced by the last hourly bar of that day", async () => {
  const desk = world();
  desk.vendor.previousClose = null;
  await desk.check({ SPY: 97, TLT: 97 });
  assert.deepEqual(desk.alerts().map((a) => [a.fund, a.move]), [["SPY", "-2.02%"], ["TLT", "-2.02%"]]);
  assert.deepEqual(desk.problems(), []);
});

test("a price that stopped moving is reported and wakes nobody", async () => {
  const desk = world();
  desk.time.now = newYork(13, 30); // the last bar is still the 10:30 one
  await desk.check({ SPY: 90 });
  assert.deepEqual(desk.alerts(), []);
  assert.equal(desk.problems().length, 2);
});

test("a failing vendor is reported once a day and recovers", async () => {
  const desk = world();
  await desk.check(); // stores good bars: they must not be used later
  desk.vendor.error = new Error("vendor down");
  for (let i = 0; i < 3; i += 1) {
    desk.later();
    await desk.check({ SPY: 90 });
  }
  assert.deepEqual(desk.alerts(), []);
  assert.equal(desk.problems().length, 2);
  assert.ok(desk.problems().every((text) => text.includes("vendor down")));

  desk.vendor.error = null;
  desk.later();
  await desk.check({ SPY: 90 });
  assert.equal(desk.alerts().length, 1);
});

test("a holiday is not a problem, an unreadable broker clock is", async () => {
  const desk = world();
  desk.vendor.lastBar = newYork(14, 30, MONDAY);
  desk.broker.market_open = false;
  await desk.check({ SPY: 90 });
  assert.deepEqual([desk.alerts(), desk.problems()], [[], []]);

  desk.broker.isMarketOpen = async () => {
    throw new Error("clock down");
  };
  await desk.check();
  assert.equal(desk.problems().length, 2);
});

for (const now of [newYork(8), newYork(18), newYork(11, 30, "2026-12-12")]) {
  test(`nothing is asked while the market is closed: ${now.toISOString()}`, async () => {
    const desk = world();
    desk.time.now = now;
    desk.vendor.error = new Error("the vendor must not be called");
    await desk.check();
    assert.deepEqual([desk.alerts(), desk.problems()], [[], []]);
  });
}

test("runs every hour of the session and after the close", async () => {
  const desk = world();
  let now = newYork(9, 31);
  await desk.job.run(now);
  const runs = [];
  for (let i = 0; i < 8; i += 1) {
    now = desk.job.nextRun(now)!;
    runs.push(now);
    await desk.job.run(now);
  }
  assert.deepEqual(
    runs, [...[10, 11, 12, 13, 14, 15].map((h) => newYork(h, 30)), newYork(16), newYork(10, 30, "2026-12-09")],
  );
});
