import assert from "node:assert/strict";
import { test } from "node:test";
import { earningsCalendar, economicCalendar } from "../../src/data/calendars.ts";
import { priceBars, sectorPerformance, security } from "../../src/data/feeds.ts";
import { macroSeries } from "../../src/data/macro.ts";
import { addDays } from "../../src/data/vendor-times.ts";
import { fixture, serve, YAHOO_SESSION } from "./vendors/fake.ts";

const today = new Date().toISOString().slice(0, 10);
/** A fake account for data requests. */
const account = (settings: Record<string, string> = {}, credentials: Record<string, string> = {}) =>
  ({ settings, credentials });

/** A chart answer with one bar per day ending today, closes 100, 101, ... */
function chart(count: number): string {
  const timestamp = Array.from({ length: count }, (_, i) =>
    Date.parse(`${addDays(today, i - count + 1)}T14:30:00Z`) / 1000);
  const closes = timestamp.map((_, i) => 100 + i);
  const quote = [{ open: closes, high: closes, low: closes, close: closes, volume: closes }];
  const meta = { exchangeTimezoneName: "America/New_York" };
  return JSON.stringify({ chart: { result: [{ meta, timestamp, indicators: { quote } }], error: null } });
}

test("bars are stored under our symbol, whatever the vendor calls it", async () => {
  serve([["chart/BRK.B", new Response("{}", { status: 404 })], ["chart/BRK-B", chart(2)]]);
  const bars = await priceBars(
    { ...account(), spellings: { resolve: () => ["BRK-B"],
      /** Remembers nothing. */ remember() {},
      /** Has no failures to forget. */ forgetFailure() {} } },
    " brk.b ", new Date(`${addDays(today, -5)}T00:00:00Z`), new Date());
  assert.deepEqual(bars.map((bar) => bar.symbol), ["BRK.B", "BRK.B"]);
});

test("sector performance over trading days; no data for a period is null", async () => {
  serve([["v8/finance/chart", chart(30)]]);
  const rows = await sectorPerformance(account());
  assert.equal(rows.length, 11);
  assert.deepEqual(rows[0], {
    sector: "Technology", ts: today, source: "openbb:yfinance",
    perf: { "1d": 0.7813, "1w": 4.0323, "1m": 19.4444, "3m": null },
  });
});

test("an unknown security is null", async () => {
  const missing = { quoteSummary: { result: null, error: { code: "Not Found", description: "Quote not found" } } };
  serve([...YAHOO_SESSION, ["quoteSummary", new Response(JSON.stringify(missing), { status: 404 })]]);
  assert.equal(await security(account(), "nope"), null);
});

test("earnings only of the asked companies", async () => {
  serve([["calendar/earnings", fixture("nasdaq-earnings.json")]]);
  const events = await earningsCalendar(account(), ["bny"]);
  assert.equal(events.length, 15);
  assert.ok(events.every((event) => event.ticker === "BNY"));
});

test("one calendar vendor failing does not stop the others; all failing is an error", async () => {
  const settings = { "data.vendor.macro_calendar": "nasdaq,bea" };
  serve([["economicevents", new Response("", { status: 500 })], ["release_dates", fixture("bea.json")]]);
  const events = await economicCalendar(account(settings), "2027-01-01", "2027-01-02");
  assert.deepEqual(events.map((event) => [event.kind, event.title]),
    [["macro", "Trade Balance"], ["macro", "GDP"], ["macro", "PCE (Personal Income and Outlays)"],
      ["macro", "Trade Balance"]]);
  serve([["economicevents", new Response("", { status: 500 })], ["release_dates", "{}"]]);
  await assert.rejects(economicCalendar(account(settings), "2027-01-01", "2027-01-02"), /unavailable/);
});

test("macro basket without a FRED key: official sources, the spread and exchange rates", async () => {
  const oecd = "X,TIME_PERIOD,OBS_VALUE\na,2026-08,3.0\n";
  const h15 = `"Time Period","RIFLGFCM03_N.B","RIFLGFCY02_N.B","RIFLGFCY10_N.B","RIFLGFCY30_N.B"\n${today},4,4.5,5,5.5\n`;
  const calls = serve([
    ["DF_QNA", "TIME_PERIOD,OBS_VALUE\n2026-Q3,25989610.9\n"],
    ["sdmx.oecd.org", oecd], ["effr", fixture("effr.json")], ["datadownload", h15], ["v8/finance/chart", chart(3)],
  ]);
  const rows = await macroSeries(account());
  /** The last stored row of a macro series. */
  const latest = (id: string) => rows.filter((row) => row.series_id === id).at(-1);
  assert.equal(latest("T10Y2Y")?.value, 0.5);
  assert.equal(latest("DGS3M")?.value, 4);
  assert.equal(latest("GDPC1")?.value, 25989.6109);
  assert.equal(latest("CPI")?.source, "openbb:oecd");
  assert.equal(latest("FX_EURUSD")?.value, 102);
  assert.equal(calls.filter((call) => call.url.includes("datadownload")).length, 1);
  assert.ok(calls.every((call) => !call.url.includes("stlouisfed")));
});

test("macro with a key asks FRED first and falls back when it fails", async () => {
  const keyed = account({}, { fred_api_key: "k" });
  serve([["series/observations", fixture("fred-series.json")]]);
  assert.equal((await macroSeries(keyed, "UNRATE"))[0]?.source, "openbb:fred");
  serve([["series/observations", new Response("", { status: 500 })],
    ["sdmx.oecd.org", "TIME_PERIOD,OBS_VALUE\n2026-08,4.1\n"]]);
  assert.deepEqual(await macroSeries(keyed, "UNRATE"),
    [{ series_id: "UNRATE", ts: "2026-08-01T00:00:00Z", value: 4.1, source: "openbb:oecd" }]);
});
