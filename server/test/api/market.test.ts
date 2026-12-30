import assert from "node:assert/strict";
import { test } from "node:test";
import { marketRoutes } from "../../src/api/market.ts";
import { testRuntime } from "../runtime/reads/fixtures.ts";

const app = marketRoutes(() => testRuntime()); // 35 daily bars from 2026-01-01

/** Calls the API and returns the status and the body. */
async function get(path: string): Promise<[number, any]> {
  const response = await app.request(path);
  return [response.status, await response.json()];
}

test("bars are the last ones of the range, with the time in seconds", async () => {
  const [status, bars] = await get("/read/bars?ticker=aapl&limit=2&end=2026-01-10T00:00:00Z");
  assert.equal(status, 200);
  assert.deepEqual(bars.map((bar: any) => [bar.time, bar.close]), [[1767916800, 109], [1768003200, 110]]);
  assert.equal((await get("/read/bars?ticker=aapl&start=2026-02-04T00:00:00Z"))[1].length, 1);
});

test("indicators are computed on the history and cut to the selected bars", async () => {
  const [status, body] = await get("/read/indicators?ticker=aapl&names=sma2,macd,pivot,ema100&limit=3");
  assert.equal(status, 200);
  assert.deepEqual([body.ticker, body.timeframe, body.series.length], ["AAPL", "1h", 3]);
  assert.deepEqual(body.indicators.sma2, [132.5, 133.5, 134.5]);
  assert.deepEqual(body.indicators.ema100, [null, null, null]);
  assert.equal(body.indicators.macd_line.length, 3);
  assert.equal(body.indicators.pivot_r2.length, 3);
});

test("bad requests are a 422", async () => {
  for (const [query, detail] of [
    ["ticker=%20", "Invalid ticker, timeframe or limit"],
    ["ticker=a&limit=0", "Invalid ticker, timeframe or limit"],
    ["ticker=a&start=2026-01-01T00:00:00", "Dates must include a timezone"],
    ["ticker=a&start=2026-02-01T00:00:00Z&end=2026-01-01T00:00:00Z", "start must precede end"],
  ]) {
    assert.deepEqual(await get(`/read/bars?${query}`), [422, { detail }]);
  }
  assert.deepEqual(await get("/read/indicators?ticker=a&names=vwap"), [422, { detail: "Indicator 'vwap' unsupported" }]);
  assert.deepEqual(await get("/read/indicators?ticker=a&names=ema0"), [422, { detail: "Invalid indicator window" }]);
});
