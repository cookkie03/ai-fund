import assert from "node:assert/strict";
import { test } from "node:test";
import { lastFetch, intervalFor, isMarketOpen, urgencyFactor } from "../../src/data/adaptive.ts";
import { pausedUntil, recordRateLimit } from "../../src/data/backoff.ts";
import { createMarketData } from "../../src/data/market-data.ts";
import { discoverTickers, earliestDue, refresh } from "../../src/data/refresh.ts";
import { VendorUnavailable } from "../../src/data/vendors/http.ts";
import { extractors } from "../../src/runtime/reads/extractors.ts";
import { addWatchlist } from "../../src/storage/office/tickers.ts";
import { testRuntime } from "../runtime/reads/fixtures.ts";
import { bar, world } from "./cache-world.ts";

const MONDAY_OPEN = new Date("2026-12-07T16:00:00Z");
const SUNDAY = new Date("2026-12-06T16:00:00Z");

test("the market is open on weekdays inside the session", () => {
  assert.equal(isMarketOpen(MONDAY_OPEN), true);
  assert.equal(isMarketOpen(SUNDAY), false);
  assert.equal(isMarketOpen(new Date("2026-12-07T22:00:00Z")), false);
});

test("urgency grows with the distance from a level", () => {
  const cases = [[null, false, 4], [5, false, 4], [0.5, false, 1], [2, false, 2.5], [9, true, 1]] as const;
  for (const [distance, held, factor] of cases) assert.equal(urgencyFactor(distance, held), factor);
});

test("prices of a name near a level refresh faster than a far one, all slow down when closed", () => {
  const { db } = world();
  for (let day = 1; day <= 15; day += 1) {
    db.run("INSERT INTO prices_ohlcv (symbol, ts, interval, o, h, l, c, v, source, fetched_at) VALUES ('AAPL', ?, '1d', 100, 101, 99, 100, 1, 's', ?)",
      `2026-11-${10 + day}`, "2026-11-30T00:00:00Z");
  }
  /** The refresh interval in hours for a ticker with this draft price. */
  const hours = (price: number, now: Date) => {
    db.run("INSERT OR REPLACE INTO ticker_state (ticker, state_json, updated_ts) VALUES ('AAPL', ?, 'x')",
      JSON.stringify({ draft: { entry: price } }));
    return intervalFor(db, "prices_ohlcv", "AAPL", now) / 3_600_000;
  };
  assert.equal(hours(101, MONDAY_OPEN), 1);
  assert.equal(hours(150, MONDAY_OPEN), 4);
  assert.equal(hours(101, SUNDAY), 4);
});

test("the pause doubles up to one hour and survives in the database", () => {
  const { db } = world();
  const error = new Error("429 Too Many Requests");
  /** Records a rate limit and returns the minutes to wait. */
  const minutes = () => (recordRateLimit(db, "news", error, MONDAY_OPEN).getTime() - MONDAY_OPEN.getTime()) / 60_000;
  assert.deepEqual([minutes(), minutes(), minutes()], [1, 2, 4]);
  for (let i = 0; i < 6; i += 1) minutes();
  assert.equal(minutes(), 60);
  assert.ok(pausedUntil(db, "news", MONDAY_OPEN));
});

test("refresh fetches every kind for watchlist and portfolio", async () => {
  const { cache, db } = world("2026-12-09T17:00:00Z", { prices: async (_a, symbol) => [bar("2026-12-09", 1, symbol)] });
  addWatchlist(db, { ticker: "AAPL" });
  db.run("INSERT INTO portfolio_snapshots (ts, equity, cash, positions_json) VALUES ('x', 1, 1, ?)",
    JSON.stringify([{ symbol: "nvda" }]));
  assert.deepEqual(discoverTickers(db), ["AAPL", "NVDA"]);
  const report = await refresh(cache, { kinds: ["prices_ohlcv"] });
  assert.equal(report.refreshed, 2);
  assert.deepEqual(report.results, { AAPL: { prices_ohlcv: "ok" }, NVDA: { prices_ohlcv: "ok" } });
});

test("adaptive refresh asks only what is due, waits after a failure and reports status", async () => {
  let calls = 0;
  const { cache, db, at } = world("2026-12-07T16:00:00Z", {
    insider: async () => {
      calls += 1;
      throw new VendorUnavailable("sec: HTTP 429", 60_000);
    },
  });
  addWatchlist(db, { ticker: "AAPL" });
  /** Runs an adaptive refresh of insider data. */
  const run = () => refresh(cache, { adaptive: true, kinds: ["insider"] });
  assert.equal((await run()).errors.length, 1);
  at("2026-12-07T17:00:00Z");
  assert.equal((await run()).not_due, 1);
  assert.equal(calls, 1);
  const insider = extractors(testRuntime({ db: cache.db, clock: cache.clock })).find((entry) => entry.kind === "insider")!;
  assert.match(insider.last_error!, /AAPL: sec: HTTP 429/);
  assert.deepEqual(insider.missing, ["AAPL"]);
  assert.equal(insider.next_due, "2026-12-08T04:00:00Z");
  assert.ok(earliestDue(cache));
});

test("market data: a quote never invents a price, only upcoming events are listed", async () => {
  /** A fake macro calendar event. */
  const event = (title: string, ts: string) => ({ kind: "macro", title, ts, source: "nasdaq", country: "US" });
  const { cache } = world("2026-12-09T17:00:00Z", {
    prices: async () => [],
    econ_calendar: async () => [event("Past", "2026-12-01T13:30:00Z"), event("Next", "2026-12-15T13:30:00Z")],
  });
  const market = createMarketData(cache);
  await assert.rejects(market.quote("zzz"), /no price data available for ZZZ/);
  assert.deepEqual((await market.econCalendar()).map((row) => row.event_name), ["Next"]);
  assert.equal((await market.econCalendar())[0]!.stale, false);
});

test("the last fetch of a ticker's news is found by the tickers of the article", async () => {
  const article = { headline: "h", summary: "", url: "https://example.com/a", source: "x", published_at: "2026-12-07T10:00:00Z", symbols: ["AAPL"] };
  const { cache } = world("2026-12-07T16:00:00Z", { news: async () => [article] as never });
  await cache.get("news", "AAPL");
  assert.equal(lastFetch(cache.db, "news", "AAPL")?.toISOString(), "2026-12-07T16:00:00.000Z");
  assert.equal(lastFetch(cache.db, "news", "MSFT"), null);
});
