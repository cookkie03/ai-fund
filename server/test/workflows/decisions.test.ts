import assert from "node:assert/strict";
import { test } from "node:test";

import { updateRiskLimits } from "../../src/execution/risk-limits.ts";
import { setTickerState } from "../../src/storage/office/tickers.ts";
import { orderDraft } from "../../src/execution/order-draft.ts";
import { cancelBuysAtCheck, submitAcceptedOrder } from "../../src/execution/order-flow.ts";
import { toIso } from "../../src/clock.ts";
import { deliver } from "../../src/workflows/office.ts";
import {
  ensureFutureScheduledTask, processDraft, readRiskContext, tickerStateOf,
} from "../../src/workflows/cycle-decisions.ts";
import { createTestOffice, taskFor } from "./office-desk.ts";
import { fakeMarketData } from "../tools/fakes.ts";

const TEXT = {
  symbol: "AAPL", side: "buy" as const, entry: "150", stop: "140", take_profit: "170", quantity: "10",
  risk_reward: "2", risk_amount: "100", notional: "1500", atr: null,
};
const STATE = { draft: { side: "buy", text: TEXT } };
/** The cycle reference for AAPL. */
const cycleOf = (t: ReturnType<typeof createTestOffice>) => ({ office: t.office, ticker: "AAPL", cycleId: 0 });

test("a corrupt state is reported once per cycle and read as empty", () => {
  const t = createTestOffice();
  t.db.run("INSERT INTO ticker_state (ticker, state_json, updated_ts) VALUES ('AAPL', '{oops', 'x')");
  const cycle = cycleOf(t);
  assert.equal(tickerStateOf(cycle), null);
  assert.equal(tickerStateOf(cycle), null);
  assert.equal(t.inbox("ticker_state_corrupt").length, 1);
});

test("a draft on the wrong side or without its text never becomes an order", async () => {
  const t = createTestOffice({ marketData: { ...fakeMarketData(), quote: async () => { throw new Error("down"); } } });
  for (const state of [STATE, {}]) {
    const result = await processDraft(cycleOf(t), "sell", state);
    assert.deepEqual(result.reasons, ["No valid order draft present in state"]);
  }
  assert.equal((await t.broker.getOpenOrders()).length, 0);
});

test("the earnings embargo set by the user refuses the buy; unreadable dates block it", async () => {
  for (const earningsDates of [async () => [{ date: "2026-06-02" }], async () => { throw new Error("vendor down"); }]) {
    const t = createTestOffice({ marketData: { ...fakeMarketData(), earningsDates } });
    updateRiskLimits(t.db, t.office.settings.limits, { earnings_embargo_days: 2 }, "test", "luca");
    const result = await processDraft(cycleOf(t), "buy", STATE);
    assert.match(result.reasons.join(), /arning/);
    assert.equal((await t.broker.getOpenOrders()).length, 0);
  }
});

for (const chosenBy of ["nobody", "thesis"]) {
  test(`a buy of the evening lives through the next session (date chosen by ${chosenBy})`, async () => {
    const t = createTestOffice({ now: new Date("2026-01-08T22:00:00Z") }); // Thursday 17:00 in New York
    const bought = await submitAcceptedOrder(t.office.flow, {
      ticker: "AAPL", action: "BUY", draft: orderDraft(TEXT), context: await readRiskContext(t.office, "AAPL"),
    });
    if (chosenBy === "thesis") {
      setTickerState(t.db, { ticker: "AAPL", state: { thesis: { next_check_date: "2026-01-09" } } });
    }
    ensureFutureScheduledTask(cycleOf(t));
    /** The current status of the bought order. */
    const status = () => t.db.get<{ status: string }>("SELECT status FROM orders WHERE id = ?", bought.order_id!)!.status;
    for (const [at, expected] of [["2026-01-09T21:30:00Z", "submitted"], ["2026-01-12T00:00:00Z", "cancelled"]]) {
      t.time.now = new Date(at!);
      await cancelBuysAtCheck(t.office.flow, toIso(t.time.now));
      assert.equal(status(), expected);
    }
  });
}

test("the check of a ticker cancels its unfilled buy before the cycle", async () => {
  const t = createTestOffice({ now: new Date("2026-05-29T15:00:00Z") });
  await submitAcceptedOrder(t.office.flow, {
    ticker: "AAPL", action: "BUY", draft: orderDraft(TEXT), context: await readRiskContext(t.office, "AAPL"),
  });
  t.db.run(
    "INSERT INTO scheduled_tasks (agent, chat, when_ts, source, reason, data_json, status, attempts) VALUES " +
      "('portfolio_manager', 'AAPL', '2026-06-01T00:00:00Z', 'agent', 'Next check', '{}', 'pending', 0)",
  );
  t.time.now = new Date("2026-06-01T10:00:00Z");
  await deliver(t.office, taskFor());
  assert.equal(t.broker.cancelled_orders.length, 1);
});
