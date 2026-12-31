/** References in a reply and the title that replaces the provisional one. */
import assert from "node:assert/strict";
import test from "node:test";

import { extractRefs, finalTitle } from "../../src/bridge/refs.ts";

test("tickers, numbered entities and agents are found once each", () => {
  const refs = extractRefs("NVDA and NVDA: order #12, trade 3, proposal n. 4; ask the Risk Analyst. RSI is OK.");
  assert.deepEqual(refs.map((ref) => `${ref.type}:${ref.id}`), [
    "ticker:NVDA", "order:12", "trade:3", "proposal:4", "agent:risk_analyst",
  ]);
});

test("a title is cut at a whole word", () => {
  assert.equal(finalTitle("Check the portfolio and see..."), "Portfolio Analysis");
  assert.equal(finalTitle("Explain supercalifragilisticexpialidocious..."), "Explain");
});
