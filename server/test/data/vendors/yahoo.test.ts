import assert from "node:assert/strict";
import { test } from "node:test";
import { VendorUnavailable } from "../../../src/data/vendors/http.ts";
import { yahooStatements } from "../../../src/data/vendors/yahoo-statements.ts";
import { yahooConsensus, yahooHistory, yahooMetrics, yahooNews, yahooProfile } from "../../../src/data/vendors/yahoo.ts";
import { fixture, serve, YAHOO_SESSION } from "./fake.ts";

const start = new Date("2026-12-23T00:00:00Z");
const end = new Date("2026-12-28T00:00:00Z");

test("daily bars are dated by the exchange day and kept inside the two days", async () => {
  serve([["v8/finance/chart/AAPL", fixture("yahoo-chart.json")]]);
  const bars = await yahooHistory("AAPL", start, end, "1d");
  // The recorded answer starts on the 22nd, the day asked from the vendor to cover time zones.
  assert.deepEqual(bars.map((bar) => bar.ts), ["2026-12-23T00:00:00Z", "2026-12-24T00:00:00Z"]);
  assert.equal(bars[1]!.c, 345.6700134277344);
  assert.equal(bars[0]!.source, "openbb:yfinance");
  await assert.rejects(yahooHistory("AAPL", start, end, "3d"), /interval/);
});

test("an unknown symbol is an empty answer, a server error is not", async () => {
  const missing = { chart: { result: null, error: { code: "Not Found", description: "No data found" } } };
  serve([["chart/NOPE", new Response(JSON.stringify(missing), { status: 404 })]]);
  assert.deepEqual(await yahooHistory("NOPE", start, end, "1d"), []);
  serve([["chart/AAPL", new Response("", { status: 503 })]]);
  await assert.rejects(yahooHistory("AAPL", start, end, "1d"), VendorUnavailable);
});

test("metrics, consensus and profile from quoteSummary", async () => {
  serve([
    ...YAHOO_SESSION,
    ["quoteSummary/AAPL", fixture("yahoo-quote-summary.json")],
    ["fundamentals-timeseries", fixture("yahoo-peg.json")],
  ]);
  const metrics = await yahooMetrics("AAPL");
  assert.equal(metrics.market_cap, 4990351441920);
  assert.equal(metrics.dividend_yield, 0.31);
  assert.ok((metrics.dividend_yield_5y_avg as number) < 0.1);
  assert.equal((await yahooConsensus("AAPL")).recommendation, "buy");
  assert.deepEqual(await yahooProfile("AAPL"), {
    symbol: "AAPL", name: "Apple Inc.", sector: "Technology", industry: "Consumer Electronics", issue_type: "EQUITY",
  });
});

test("news from the search", async () => {
  serve([...YAHOO_SESSION, ["v1/finance/search", fixture("yahoo-search.json")]]);
  const articles = await yahooNews("AAPL");
  assert.equal(articles.length, 2);
  assert.match(articles[0]!.published_at, /Z$/);
  assert.equal(articles[0]!.summary, null);
});

test("statements use the stored line names", async () => {
  serve([...YAHOO_SESSION, ["fundamentals-timeseries", fixture("yahoo-timeseries.json")]]);
  const { annual } = await yahooStatements("AAPL");
  const newest = annual.income_statement[0]!;
  assert.equal(newest.period_ending, "2026-09-30");
  assert.equal(newest.net_income, 112010000000 + 20165000000);
  assert.equal(newest.research_and_development_expense, 45765000000);
});
