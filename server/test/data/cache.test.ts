import assert from "node:assert/strict";
import { test } from "node:test";
import type { CacheKind } from "../../src/data/cache.ts";
import { VendorRefused, VendorUnavailable } from "../../src/data/vendors/http.ts";
import { bar, world } from "./cache-world.ts";

test("an old database gets the columns the cache needs", () => {
  const { cache, db } = world();
  assert.deepEqual(cache.schemaAdded.length, 4);
  assert.ok(db.all("PRAGMA table_info(securities)").some((column) => column.name === "fetched_at"));
  assert.deepEqual(world(undefined, {}, db).cache.schemaAdded, []);
});

test("daily bars are fresh until the next New York close", async () => {
  let calls = 0;
  const { cache, at } = world("2026-12-09T19:00:00Z", {
    prices: async () => [bar("2026-12-09T00:00:00Z", 100 + calls++)],
  });
  await cache.get("prices_ohlcv", "AAPL");
  at("2026-12-09T20:30:00Z"); // 15:30 New York
  assert.equal((await cache.get("prices_ohlcv", "AAPL")).rows.length, 1);
  assert.equal(calls, 1);
  at("2026-12-09T21:30:00Z");
  assert.equal((await cache.get("prices_ohlcv", "AAPL")).rows[0]!.c, 101);
  assert.equal(calls, 2);
});

test("intraday bars are fresh for one bar, weekly ones until the close", async () => {
  for (const [interval, fresh, expired] of [
    ["30m", "2026-12-09T17:29:00Z", "2026-12-09T17:30:00Z"],
    ["1h", "2026-12-09T17:59:00Z", "2026-12-09T18:00:00Z"],
    ["1w", "2026-12-09T20:00:00Z", "2026-12-09T22:00:00Z"],
  ] as const) {
    let calls = 0;
    const { cache, at } = world("2026-12-09T17:00:00Z", {
      prices: async () => {
        calls += 1;
        return [bar("2026-12-09T00:00:00Z", 100, "AAPL", interval)];
      },
    });
    await cache.get("prices_ohlcv", "AAPL", { interval });
    at(fresh);
    await cache.get("prices_ohlcv", "AAPL", { interval });
    assert.equal(calls, 1, interval);
    at(expired);
    await cache.get("prices_ohlcv", "AAPL", { interval });
    assert.equal(calls, 2, interval);
  }
});

test("a macro series lasts as long as its frequency", async () => {
  const { cache, at, state } = world("2026-10-01T12:00:00Z", {
    macro_series: async (_account, id) => [{ series_id: id, ts: "2026-09-01T00:00:00Z", value: 2, source: "openbb:fred" }],
  });
  await cache.get("macro_series", "GDP");
  await cache.get("macro_series", "CPI");
  at("2026-11-15T12:00:00Z");
  state.feeds.macro_series = async () => {
    throw new VendorUnavailable("fred: down");
  };
  assert.equal((await cache.get("macro_series", "GDP")).stale, false);
  assert.equal((await cache.get("macro_series", "CPI")).stale, true);
});

test("a failed refresh serves the old rows marked stale, and recovers", async () => {
  /** A fake ratios answer. */
  const answer = async () => ({ source: "openbb:yfinance", data: { pe: 10 } });
  const { cache, at, state, db } = world("2026-12-01T12:00:00Z", { ratios: answer });
  await cache.get("ratios", "AAPL");
  at("2026-12-20T12:00:00Z");
  state.feeds.ratios = async () => {
    throw new Error("vendor broke");
  };
  const old = await cache.get("ratios", "AAPL");
  assert.equal(old.stale, true);
  assert.match(String(old.error), /vendor broke/);
  assert.deepEqual(old.rows[0]!.data, { pe: 10 });
  assert.equal(db.get("SELECT stale FROM ratios")!.stale, 1);
  state.feeds.ratios = answer;
  assert.equal((await cache.get("ratios", "AAPL")).stale, false);
  assert.equal(db.get("SELECT MIN(stale) AS stale FROM ratios")!.stale, 0);
});

test("a failure with nothing stored rejects", async () => {
  const { cache } = world(undefined, { ratios: async () => Promise.reject(new Error("vendor broke")) });
  await assert.rejects(cache.get("ratios", "AAPL"), /vendor broke/);
});

test("an empty answer over old data is a failure; with nothing stored it is the answer", async () => {
  const cases: [CacheKind, string | null, unknown, unknown][] = [
    ["ratios", "AAPL", { source: "s", data: { pe: 1 } }, { source: "s", data: {} }],
    ["ratings", "AAPL", { source: "s", data: { target: 1 } }, { source: "s", data: {} }],
    ["fundamentals", "AAPL", { source: "s", data: { annual: {} } }, { source: "s", data: {} }],
    ["insider", "AAPL", [{ transaction_date: "2026-11-01", source: "s" }], []],
    ["securities", "AAPL", { symbol: "AAPL", name: "Apple", source: "s" }, null],
    ["macro_series", "CPI", [{ series_id: "CPI", ts: "2026-09-01", value: 1, source: "s" }], []],
    ["econ_calendar", null, [{ kind: "macro", title: "CPI", ts: "2026-12-15T13:30:00Z", source: "s" }], []],
    ["sector_performance", null, [{ sector: "Energy", ts: "2026-12-01", perf: {}, source: "s" }], []],
  ];
  for (const [kind, key, data, empty] of cases) {
    let answer = empty;
    const feeds = { [kind]: async () => answer };
    const { cache, at } = world("2026-12-09T17:00:00Z", feeds);
    assert.deepEqual((await cache.get(kind, key)).rows, [], kind);
    answer = data;
    await cache.get(kind, key);
    at("2027-03-09T17:00:00Z");
    answer = empty;
    const old = await cache.get(kind, key);
    assert.equal(old.stale, true, kind);
    assert.match(String(old.error), new RegExp(`returned no ${kind}`));
  }
});

test("concurrent callers share one request", async () => {
  let calls = 0;
  const { cache } = world(undefined, {
    ratios: async () => {
      calls += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return { source: "s", data: { pe: 1 } };
    },
  });
  const [first, second] = await Promise.all([cache.get("ratios", "AAPL"), cache.get("ratios", "AAPL")]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
});

test("a rate-limited vendor is not asked again until its pause ends", async () => {
  let calls = 0;
  const { cache, at } = world("2026-12-09T17:00:00Z", {
    ratios: async () => {
      calls += 1;
      throw new VendorUnavailable("yfinance: HTTP 429", 300_000);
    },
  });
  await assert.rejects(cache.get("ratios", "AAPL"), /429/);
  await assert.rejects(cache.get("ratios", "MSFT"), /paused until 2026-12-09T17:05:00Z.*429/);
  assert.equal(calls, 1);
  at("2026-12-09T17:05:01Z");
  await assert.rejects(cache.get("ratios", "AAPL"), /429/);
  assert.equal(calls, 2);
});

test("a refused key is asked again only after a setting changes", async () => {
  let calls = 0;
  const { cache, state } = world(undefined, {
    fundamentals: async () => {
      calls += 1;
      throw new VendorRefused("sec: write who you are");
    },
  });
  await assert.rejects(cache.get("fundamentals", "AAPL"), /write who you are/);
  await assert.rejects(cache.get("fundamentals", "MSFT"), /write who you are/);
  assert.equal(calls, 1);
  state.settings["data.sec_user_agent"] = "Test test@example.com";
  await assert.rejects(cache.get("fundamentals", "AAPL"), /write who you are/);
  assert.equal(calls, 2);
});

test("bars: first the whole window, then only the missing part; a restatement replaces the history", async () => {
  const starts: string[] = [];
  let factor = 1;
  const days = Array.from({ length: 900 }, (_, i) => new Date(Date.UTC(2024, 9, 1 + i)).toISOString().slice(0, 10));
  const { cache, at, state, count, db } = world("2026-12-09T22:00:00Z", {
    prices: async (_account, symbol, start, end) => {
      starts.push(start.toISOString().slice(0, 10));
      return days
        .filter((day) => day >= starts.at(-1)! && day <= end.toISOString().slice(0, 10))
        .map((day) => bar(`${day}T00:00:00Z`, 100 * factor, symbol));
    },
  });
  await cache.get("prices_ohlcv", "AAPL");
  assert.equal(count("prices_ohlcv"), 731);
  at("2026-12-10T22:00:00Z");
  await cache.get("prices_ohlcv", "AAPL");
  assert.equal(starts.at(-1), "2026-12-05");
  assert.equal(count("prices_ohlcv"), 732);
  factor = 0.5;
  at("2026-12-11T22:00:00Z");
  await cache.get("prices_ohlcv", "AAPL");
  assert.equal(db.get("SELECT MAX(c) AS c FROM prices_ohlcv")!.c, 50);
  state.feeds.prices = async () => [];
  at("2026-12-14T22:00:00Z");
  const old = await cache.get("prices_ohlcv", "AAPL");
  assert.match(String(old.error), /returned no 1d bars for AAPL/);
});

test("a crash while storing leaves nothing behind", async () => {
  const { cache, count } = world(undefined, {
    insider: async () => [{ transaction_date: "2026-11-01", source: "s" }, { transaction_date: "2026-11-02", source: {} }],
  });
  await assert.rejects(cache.get("insider", "AAPL"));
  assert.equal(count("insider"), 0);
});

test("a trade stored by Python is not stored twice when its filing is read again", async () => {
  const url = "https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/form4.xml";
  const { cache, db } = world("2026-12-09T17:00:00Z", {
    insider: async () => ["A", "B"].map((owner) => (
      { owner_name: owner, transaction_date: "2026-11-02", securities_transacted: 10, footnote: null, filing_url: url, source: "openbb:sec" }
    )),
  });
  // As Python wrote them: sorted keys, spaces, absent values left out. One more filing stays untouched.
  const insert = "INSERT INTO insider (symbol, transaction_date, source, fetched_at, stale, data_json) VALUES ('AAPL', ?, 'openbb:sec', '2026-12-01T10:00:00Z', 0, ?)";
  for (const owner of ["A", "B"]) {
    db.run(insert, "2026-11-02",
      `{"filing_url": "${url}", "owner_name": "${owner}", "securities_transacted": 10.0, "source": "openbb:sec", "transaction_date": "2026-11-02"}`);
  }
  db.run(insert, "2026-10-01", '{"filing_url": "https://example.com/other.xml", "owner_name": "C"}');
  const trades = await cache.get("insider", "AAPL", { force: true });
  assert.deepEqual(trades.rows.map((row) => (row.data as { owner_name: string }).owner_name).sort(), ["A", "B", "C"]);
});

test("unchanged statements stay one row, also when written by Python", async () => {
  const data = { annual: { balance_sheet: "none" }, quarterly: {} };
  const { cache, db, count, at } = world("2026-12-09T17:00:00Z", {
    fundamentals: async () => ({ source: "openbb:sec", data }),
  });
  db.run("INSERT INTO fundamentals (symbol, source, fetched_at, stale, data_json) VALUES ('AAPL', 'openbb:sec', '2026-11-01T10:00:00Z', 0, ?)",
    '{"quarterly": {}, "annual": {"balance_sheet": "none"}}');
  assert.equal((await cache.get("fundamentals", "AAPL")).fetched_at, "2026-12-09T17:00:00Z");
  assert.equal(count("fundamentals"), 1);
  at("2026-12-20T17:00:00Z");
  data.annual.balance_sheet = "changed";
  await cache.get("fundamentals", "AAPL");
  assert.equal(count("fundamentals"), 2);
});

test("a moved earnings date replaces the upcoming one; an empty answer erases nothing", async () => {
  /** A fake earnings event. */
  const report = (date: string) => ({ kind: "earnings", title: "AAPL earnings", ticker: "AAPL", date, ts: date, source: "nasdaq" });
  let answer = [report("2026-09-10"), report("2026-12-15")];
  const { cache, db } = world("2026-12-09T17:00:00Z", { earnings: async () => answer });
  /** The stored earnings dates, newest first. */
  const stored = () => db.all("SELECT date FROM earnings ORDER BY date DESC").map((row) => row.date);
  await cache.get("earnings", "AAPL");
  answer = [report("2026-12-17")];
  await cache.get("earnings", "AAPL", { force: true });
  assert.deepEqual(stored(), ["2026-12-17", "2026-09-10"]);
  assert.equal(db.all("SELECT * FROM calendar_events WHERE ts >= '2026-12-09'").length, 1);
  answer = [];
  await cache.get("earnings", "AAPL", { force: true });
  assert.deepEqual(stored(), ["2026-12-17", "2026-09-10"]);
});

test("an official release date is replaced when the release moves or another source describes it", async () => {
  const date = { kind: "macro", title: "Consumer Price Index", country: "US", source: "bea", ts: "2026-12-15T13:30:00Z" };
  let answer: object[] = [date];
  const { cache, db } = world("2026-12-09T17:00:00Z", { econ_calendar: async () => answer });
  /** The calendar events as "source time" texts. */
  const events = () => db.all("SELECT source, ts FROM calendar_events ORDER BY ts").map((row) => `${row.source} ${row.ts}`);
  await cache.get("econ_calendar");
  answer = [{ ...date, ts: "2026-12-16T13:30:00Z" }];
  await cache.get("econ_calendar", null, { force: true });
  assert.deepEqual(events(), ["bea 2026-12-16T13:30:00Z"]);
  answer = [{ ...date, ts: "2026-12-16T13:30:00Z", source: "nasdaq" }];
  await cache.get("econ_calendar", null, { force: true });
  assert.deepEqual(events(), ["nasdaq 2026-12-16T13:30:00Z"]);
  assert.equal(db.all("SELECT * FROM econ_calendar").length, 1);
});
