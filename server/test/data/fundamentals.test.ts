import assert from "node:assert/strict";
import { test } from "node:test";
import { fundamentals, MISSING, statementTable } from "../../src/data/fundamentals.ts";
import { fixture, serve, YAHOO_SESSION } from "./vendors/fake.ts";

const account = { settings: { "data.sec_user_agent": "Example Name example@example.com" }, credentials: {} };
const TICKERS: [string, string] = ["company_tickers", fixture("sec-tickers.json")];
/** A Yahoo answer saying what kind of security it is. */
const type = (quoteType: string) => JSON.stringify(
  { quoteSummary: { result: [{ quoteType: { quoteType, symbol: "SPY" } }], error: null } });

test("a table: newest first, lines never reported left out, missing statement said", () => {
  const table = statementTable([
    { period_ending: "2024-12-31", a: 1, b: null },
    { period_ending: "2025-12-31", a: null, b: null },
  ], 5);
  assert.deepEqual(table, { period_ending: ["2025-12-31", "2024-12-31"], a: [null, 1] });
  assert.equal(statementTable([], 5), MISSING);
});

test("annual and quarterly statements from the SEC", async () => {
  serve([TICKERS, ["companyfacts", fixture("sec-facts.json")]]);
  const { source, data } = await fundamentals(account, "aapl");
  assert.equal(source, "openbb:sec");
  assert.ok("annual" in data && typeof data.annual.income_statement !== "string");
});

test("a fund has no statements; an unknown type is an error", async () => {
  serve([TICKERS, ...YAHOO_SESSION, ["quoteSummary/SPY", type("ETF")]]);
  assert.deepEqual((await fundamentals(account, "SPY")).data,
    { not_applicable: "ETF: a fund has no financial statements" });
  serve([TICKERS, ...YAHOO_SESSION, ["quoteSummary/SPY", new Response("", { status: 503 })]]);
  await assert.rejects(fundamentals(account, "SPY"), /security type is unknown/);
});
