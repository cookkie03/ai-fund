import assert from "node:assert/strict";
import { test } from "node:test";
import type { EconomicEvent } from "../../src/data/contracts.ts";
import { mergeEvents, releaseDay } from "../../src/data/economic-calendar.ts";

/** A test economic event. */
const event = (ts: string, title: string, source: string): EconomicEvent =>
  ({ ts, title, source, country: "United States", importance: null, actual: null, forecast: null, previous: null });

test("the same release under different names", () => {
  assert.equal(releaseDay("Core CPI (MoM)", "United States", "2027-01-13"), "CPI|united states|2027-01-13");
  assert.equal(releaseDay("Employment Situation", null, "2027-01-08"), "Jobs||2027-01-08");
  assert.equal(releaseDay("Car Registration", "Italy", "2027-01-08"), null);
});

test("a date-only event gives way to a detailed one; the first title of a day wins; soonest first", () => {
  const merged = mergeEvents([
    event("2027-01-28T13:30:00+00:00", "GDP", "bea"),
    event("2027-01-13T13:30:00+00:00", "CPI", "openbb:fred"),
    event("2027-01-13T13:30:00+00:00", "Consumer Price Index (YoY)", "openbb:nasdaq"),
    event("2027-01-13T15:00:00+00:00", "consumer price index (yoy)", "openbb:other"),
  ]);
  assert.deepEqual(merged.map((item) => [item.source, item.title]),
    [["openbb:nasdaq", "Consumer Price Index (YoY)"], ["bea", "GDP"]]);
});
