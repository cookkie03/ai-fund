import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeStatements } from "../../src/data/statement-summary.ts";

test("key lines, free cash flow and what was not reported", () => {
  const cashFlow = {
    period_ending: ["2025", "2024"], reported_currency: ["USD", "USD"],
    operating_cash_flow: [30, 20], capital_expenditure: [-5, null],
  };
  const data = { annual: { cash_flow: cashFlow }, quarterly: { cash_flow: "not filed" } };
  const answer = summarizeStatements("AAPL", [{ symbol: "AAPL", source: "s", fetched_at: "t", stale: false, data }]) as any;
  assert.deepEqual(answer.annual.cash_flow.free_cash_flow, [25, null]);
  assert.equal(answer.annual.cash_flow.currency, "USD");
  assert.deepEqual(answer.annual.cash_flow.not_reported, ["dividends_paid", "buybacks"]);
  assert.equal(answer.quarterly.cash_flow, "not filed");
});

test("what is missing is said", () => {
  assert.match(String(summarizeStatements("X", []).missing), /no financial statements/);
  const old = summarizeStatements("X", [{ stale: true, data: { market_cap: 1 } }]);
  assert.match(String(old.missing), /not downloaded yet. The last download failed/);
});
