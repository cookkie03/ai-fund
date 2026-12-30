import assert from "node:assert/strict";
import { test } from "node:test";
import { secInsiderTrades, parseForm4 } from "../../../src/data/vendors/sec-insider.ts";
import { secStatements, statementsFromFacts } from "../../../src/data/vendors/sec-statements.ts";
import { fixture, serve } from "./fake.ts";

const TICKERS: [string, string] = ["company_tickers", fixture("sec-tickers.json")];

test("statements from the recorded facts; unfiled lines are null", async () => {
  const calls = serve([TICKERS, ["companyfacts/CIK0000320193", fixture("sec-facts.json")]]);
  const statements = await secStatements("aapl", "test-agent/1.0");
  assert.equal(calls.at(-1)!.headers.get("user-agent"), "test-agent/1.0");
  const year = statements!.annual.income_statement[0]!;
  assert.equal(year.period_ending, "2026-09-26");
  assert.equal(year.total_revenue, 478834000000);
  assert.equal(year.net_income, 132175000000);
  assert.equal(year.diluted_eps, 8.98);
  assert.equal(year.total_gross_profit, null);
  assert.ok((statements!.annual.cash_flow[0]!.purchase_of_plant_property_and_equipment as number) < 0);
});

test("the fourth quarter is the year minus nine months; the share count is the one of the year", () => {
  /** A fake SEC figure for one period. */
  const fact = (start: string, end: string, val: number, form: string) =>
    ({ start, end, val, form, filed: end });
  /** The SEC facts for one unit. */
  const units = (unit: string) => ({
    units: {
      [unit]: [
        fact("2025-01-01", "2025-09-30", 6, "10-Q"),
        fact("2025-07-01", "2025-09-30", 3, "10-Q"),
        fact("2025-01-01", "2025-12-31", 10, "10-K"),
      ],
    },
  });
  const { quarterly, annual } = statementsFromFacts(
    { "us-gaap": {
      NetIncomeLoss: units("USD"),
      EarningsPerShareDiluted: units("USD/shares"),
      WeightedAverageNumberOfDilutedSharesOutstanding: units("shares"),
    } });
  assert.deepEqual(quarterly.income_statement.map((row) =>
    [row.period_ending, row.net_income, row.diluted_eps, row.weighted_ave_diluted_shares_os]),
  [["2025-12-31", 4, 4, 10], ["2025-09-30", 3, 3, 3]]);
  assert.equal(annual.income_statement[0]!.net_income, 10);
});

test("a company the SEC does not list has no statements", async () => {
  serve([TICKERS]);
  assert.equal(await secStatements("NOPE", "a"), null);
  assert.deepEqual(await secInsiderTrades("NOPE", "a"), []);
});

test("Form 4: one record per transaction with the stored words", () => {
  const trades = parseForm4(fixture("form4.xml"), "AAPL", "https://sec.test/form4.xml");
  assert.ok(trades.length > 0);
  const trade = trades[0]!;
  assert.equal(trade.symbol, "AAPL");
  assert.equal(trade.source, "openbb:sec");
  assert.equal(trade.owner_name, "Borders Ben");
  assert.match(trade.transaction_date!, /^2026-\d\d-\d\d$/);
  assert.match(trade.ownership_type!, /^(Direct|Indirect)$/);
});

test("insider trades of the recent Form 4 filings; an unreadable one is skipped", async () => {
  let served = 0;
  const calls = serve([
    TICKERS,
    ["submissions/CIK0000320193", fixture("sec-submissions.json")],
    ["Archives/edgar", () => new Response(served++ ? "<broken>" : fixture("form4.xml"))],
  ]);
  const trades = await secInsiderTrades("AAPL", "a");
  assert.ok(trades.length > 0);
  assert.equal(calls.filter((call) => call.url.includes("Archives")).length, 2);
  assert.ok(calls.every((call) => !call.url.includes("xslF345")));
});
