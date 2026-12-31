import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, CHICAGO, isoOffset, NEW_YORK, wallClock, zonedTime } from "../../src/data/vendor-times.ts";

test("a local time becomes UTC in winter and summer", () => {
  assert.equal(isoOffset(zonedTime("2027-01-13", 8, 30, NEW_YORK)), "2027-01-13T13:30:00+00:00");
  assert.equal(isoOffset(zonedTime("2026-07-01", 7, 30, CHICAGO)), "2026-07-01T12:30:00+00:00");
  assert.equal(isoOffset(zonedTime("2026-11-01", 12, 0, NEW_YORK)), "2026-11-01T17:00:00+00:00");
});

test("days and the day of an instant", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(wallClock(new Date("2026-12-30T02:00:00Z"), NEW_YORK).day, "2026-12-29");
  assert.throws(() => addDays("tomorrow", 1), /Unreadable day/);
});
