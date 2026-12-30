import assert from "node:assert/strict";
import { test } from "node:test";
import { dec } from "../../src/decimal.ts";
import { earningsFields } from "../../src/execution/earnings-embargo.ts";
import type { GateLimits } from "../../src/execution/risk-gate.ts";

/** Test risk limits with this earnings blackout. */
const limits = (days: number): GateLimits => ({
  maxRiskPerTrade: dec("0.01"), maxPositionSize: dec("0.1"), maxSectorExposure: dec("0.3"), maxOpenPositions: 30,
  minCashReserve: dec("0.05"), minRiskReward: dec("1.5"), earningsBlackoutTradingDays: days, enabled: {},
});
/** Reads the earnings fields when the calendar gives this answer. */
const read = (answer: unknown) =>
  earningsFields({ earningsDates: async () => answer }, "AAPL", "2026-11-16", limits(2));
const unreadable = { nextEarningsDate: null, earningsDateUnreadable: true };
const none = { nextEarningsDate: null, earningsDateUnreadable: false };

test("the nearest date from today on is used", async () => {
  const rows = ["2027-02-01", "2026-11-18T00:00:00+00:00", "2026-08-01"].map((date) => ({ date }));
  assert.deepEqual(await read(rows), { nextEarningsDate: "2026-11-18", earningsDateUnreadable: false });
  assert.equal((await read([{ date: "2026-11-16" }])).nextEarningsDate, "2026-11-16");
});

test("no known date does not block", async () => {
  assert.deepEqual(await read([{ date: "2026-08-01" }]), none);
  assert.deepEqual(await read([]), none);
});

test("a failed lookup is reported as unreadable", async (t) => {
  const answers: [string, unknown][] = [
    ["not a date", [{ date: "not a date" }]],
    ["impossible day", [{ date: "2026-02-30" }]],
    ["row without a date", [{}]],
    ["not a list", { error: "vendor down" }],
    ["old rows only, refresh failed", [{ date: "2026-08-01", stale: true }]],
  ];
  for (const [name, answer] of answers) await t.test(name, async () => assert.deepEqual(await read(answer), unreadable));
  const down = { earningsDates: async () => { throw new Error("vendor down"); } };
  assert.deepEqual(await earningsFields(down, "AAPL", "2026-11-16", limits(2)), unreadable);
});

test("nothing is read when the embargo is off or there is no ticker", async () => {
  const source = { earningsDates: () => { throw new Error("must not be called"); } };
  assert.deepEqual(await earningsFields(source, "AAPL", "2026-11-16", limits(0)), none);
  assert.deepEqual(await earningsFields(source, null, "2026-11-16", limits(2)), none);
});
