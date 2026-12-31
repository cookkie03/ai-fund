import assert from "node:assert/strict";
import { test } from "node:test";
import { beaEvents } from "../../../src/data/vendors/bea.ts";
import { fedFundsRate, fomcEvents, treasuryRates } from "../../../src/data/vendors/federal-reserve.ts";
import { fredReleaseEvents, fredSeries } from "../../../src/data/vendors/fred.ts";
import { VendorRefused, VendorUnavailable } from "../../../src/data/vendors/http.ts";
import { nasdaqEarnings, nasdaqEconomicEvents } from "../../../src/data/vendors/nasdaq.ts";
import { oecdSeries } from "../../../src/data/vendors/oecd.ts";
import { fixture, serve } from "./fake.ts";

test("Nasdaq earnings: one request per day, numbers without the dollar sign", async () => {
  const calls = serve([["calendar/earnings", fixture("nasdaq-earnings.json")]]);
  const events = await nasdaqEarnings("2027-01-12", "2027-01-13");
  assert.equal(calls.length, 2);
  assert.deepEqual(events[0], {
    kind: "earnings", ts: "2027-01-12T00:00:00+00:00", title: "Earnings: BNY", ticker: "BNY", importance: "high",
    actual: null, forecast: 2.36, reporting_time: "not-supplied", source: "openbb:nasdaq",
  });
});

test("Nasdaq puts an event one day late: it is asked one day later and moved back", async () => {
  /** A Nasdaq calendar row. */
  const row = (gmt: string, eventName: string) =>
    ({ gmt, eventName, country: "United States", actual: "&nbsp;", consensus: "3.1%", previous: " " });
  const rows = [row("08:30", "CPI"), row("All Day", "Holiday")];
  const calls = serve([["economicevents", JSON.stringify({ data: { rows }, status: {} })]]);
  const events = await nasdaqEconomicEvents("2026-12-23", "2026-12-23");
  assert.match(calls[0]!.url, /date=2026-12-24/);
  assert.deepEqual(events.map((event) => event.ts), ["2026-12-23T13:30:00+00:00", "2026-12-23T00:00:00+00:00"]);
  assert.deepEqual([events[0]!.actual, events[0]!.forecast, events[0]!.previous], [null, 3.1, null]);
});

test("Nasdaq: the recorded answer, a day without rows and an error message", async () => {
  serve([["economicevents", fixture("nasdaq-economic.json")]]);
  assert.equal((await nasdaqEconomicEvents("2026-12-22", "2026-12-22")).length, 5);
  serve([["economicevents", JSON.stringify({ data: { rows: null }, status: {} })]]);
  assert.deepEqual(await nasdaqEconomicEvents("2026-12-22", "2026-12-22"), []);
  /** A Nasdaq error answer. */
  const failure = (errorMessage: string) => JSON.stringify({ data: null, status: { bCodeMessage: [{ errorMessage }] } });
  serve([["economicevents", failure("Economic Events Calendar: No record found.")]]);
  assert.deepEqual(await nasdaqEconomicEvents("2027-01-02", "2027-01-02"), []);
  serve([["economicevents", failure("Internal error")]]);
  await assert.rejects(nasdaqEconomicEvents("2026-12-22", "2026-12-22"), VendorUnavailable);
});

test("FRED release calendar: Central time becomes UTC, across the clock change", async () => {
  serve([["releases/calendar", fixture("fred-calendar.json")]]);
  const events = await fredReleaseEvents(50, "Nonfarm Payrolls", "2026-01-01", "2026-04-15");
  assert.deepEqual(events.map((event) => event.ts), [
    "2026-01-09T13:30:00+00:00", "2026-02-11T13:30:00+00:00", "2026-03-06T13:30:00+00:00",
    "2026-04-03T12:30:00+00:00",
  ]);
  assert.equal(events[0]!.source, "openbb:fred");
});

test("FRED release calendar: no dates is an answer, rows we cannot find are an error", async () => {
  serve([["releases/calendar", JSON.stringify({ pager: "No release dates", ptic: 0 })]]);
  assert.deepEqual(await fredReleaseEvents(10, "CPI", "2027-01-01", "2027-02-01"), []);
  serve([["releases/calendar", JSON.stringify({ pager: "<table></table>", ptic: 3 })]]);
  await assert.rejects(fredReleaseEvents(10, "CPI", "2027-01-01", "2027-02-01"), VendorUnavailable);
});

// fred-series.json is written from FRED's documentation: there was no key to record a real answer.
test("FRED series: days without a value are skipped; a missing or bad key is refused", async () => {
  const calls = serve([["series/observations", fixture("fred-series.json")]]);
  assert.deepEqual(await fredSeries("UNRATE", "2026-09-01", "k", "pc1"),
    [{ date: "2026-09-01", value: 4.2 }, { date: "2026-11-01", value: 4 }]);
  assert.match(calls[0]!.url, /series_id=UNRATE&observation_start=2026-09-01&file_type=json&units=pc1&api_key=k/);
  await assert.rejects(fredSeries("UNRATE", "2026-09-01", ""), VendorRefused);
  serve([["series/observations", new Response("bad api_key", { status: 400 })]]);
  await assert.rejects(fredSeries("UNRATE", "2026-09-01", "wrong-key"), (error: unknown) => {
    assert.ok(error instanceof VendorRefused);
    assert.doesNotMatch(error.message, /wrong-key/);
    return true;
  });
});

test("BEA: official times in UTC, within the two days", async () => {
  serve([["release_dates.json", fixture("bea.json")]]);
  const events = await beaEvents("2027-01-01", "2027-01-31");
  assert.deepEqual(events.map((event) => [event.title, event.ts]), [
    ["GDP", "2027-01-28T13:30:00+00:00"],
    ["PCE (Personal Income and Outlays)", "2027-01-28T13:30:00+00:00"],
    ["Trade Balance", "2027-01-07T13:30:00+00:00"],
  ]);
  serve([["release_dates.json", "{}"]]);
  await assert.rejects(beaEvents("2027-01-01", "2027-01-31"), /Gross Domestic Product/);
});

test("Federal Reserve: FOMC times from New York, in a file with a byte order mark", async () => {
  serve([["calendar.json", `\uFEFF${fixture("fed-calendar.json")}`]]);
  const events = await fomcEvents("2026-12-30", "2027-02-15");
  assert.ok(events.some((event) => event.title === "FOMC Minutes" && event.ts === "2026-12-30T19:00:00+00:00"));
  assert.ok(events.every((event) => event.source === "federal_reserve" && event.ts >= "2026-12-30"));
});

test("fed funds rate oldest first, Treasury yields with missing days", async () => {
  serve([["effr", fixture("effr.json")], ["datadownload", fixture("h15.csv")]]);
  const rates = await fedFundsRate("2026-12-21", "2026-12-30");
  assert.equal(rates[0]!.date < rates.at(-1)!.date, true);
  const yields = await treasuryRates("2026-12-18", "2026-12-30");
  assert.deepEqual(yields[0], { date: "2026-12-18", month_3: 4.42, year_2: 4.81, year_10: 4.98, year_30: 5.37 });
  assert.equal(yields.find((row) => row.date === "2026-12-25")?.year_10, null);
  serve([["datadownload", "<html>maintenance</html>"]]);
  await assert.rejects(treasuryRates("2026-12-18", "2026-12-30"), VendorUnavailable);
});

test("OECD: months and quarters become their first day, GDP in billions", async () => {
  const calls = serve([["DF_PRICES_ALL", fixture("oecd-cpi.csv")], ["DF_QNA", fixture("oecd-gdp.csv")]]);
  assert.deepEqual(await oecdSeries("cpi", "2026-09-01"),
    [{ date: "2026-09-01", value: 3.737685 }, { date: "2026-11-01", value: 3.677011 }]);
  assert.equal(calls[0]!.headers.get("accept-language"), "en");
  const gdp = await oecdSeries("gdp", "2026-01-01");
  assert.deepEqual(gdp.map((row) => row.date), ["2026-01-01", "2026-04-01", "2026-07-01"]);
  assert.equal(gdp[2]!.value, 25989.6109);
});
