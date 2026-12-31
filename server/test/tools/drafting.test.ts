/** The order draft: recomputed from the shared state, the market and the account; unreadable inputs are errors. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { draftHash, orderDraft } from "../../src/execution/order-draft.ts";
import { getTickerState, setTickerState } from "../../src/storage/office/tickers.ts";
import { currentDraft } from "../../src/tools/drafting.ts";
import { call, setup } from "./fakes.ts";

const SELL_STATE = { decision: { action: "sell" } };

test("the draft follows the suggestion and the coefficients, and can be rebuilt with its hash", async () => {
  const { db, context } = setup();
  await call(context, "technical_analyst", "suggest", { ticker: "AAPL", direction: "buy", conviction: 0.8 });
  await call(context, "risk_analyst", "set_coefficients", { ticker: "AAPL", k_entry: 0.3, risk_fraction: 0.01 });
  const state = JSON.parse(getTickerState(db, "AAPL")!.state_json);
  assert.deepEqual(state.suggestions.technical_analyst, { direction: "buy", conviction: 0.8 });
  const { draft } = state;
  assert.equal(draft.side, "buy");
  assert.ok(draft.quantity > 0 && draft.stop < draft.entry && draft.take_profit > draft.entry);
  assert.equal(draftHash(orderDraft(draft.text)), draft.draft_hash);
});

test("a sell draft sells the shares the broker reports", async () => {
  const { db, context } = setup();
  setTickerState(db, { ticker: "AAPL", state: SELL_STATE });
  const { draft } = await currentDraft(context, "AAPL");
  assert.deepEqual([draft.side, draft.quantity, draft.stop], ["sell", 50, null]);
  assert.equal(draft.text.quantity, "50.0"); // the text Python writes for a float: it enters the hash
});

test("a sell without a position has no draft", async () => {
  const { db, broker, context } = setup();
  setTickerState(db, { ticker: "AAPL", state: SELL_STATE });
  broker.positions = [];
  assert.equal((await currentDraft(context, "AAPL")).draft, null);
});

test("a buy is cut to the room left under the position limit", async () => {
  const { db, context } = setup({ maxPositionFraction: () => "0.1" });
  setTickerState(db, { ticker: "AAPL", state: { decision: { action: "buy" } } });
  const { draft } = await currentDraft(context, "AAPL");
  assert.ok(draft.notional <= 2500); // 10% of 100000 minus the 7500 held
  assert.ok(draft.notional > 2300);
});

test("an unreadable price, account, position or limit is an error, never a draft", async () => {
  /** A data source that fails. */
  const broken = async () => {
    throw new Error("source unreachable");
  };
  const cases: [string, "buy" | "sell", (world: ReturnType<typeof setup>) => void][] = [
    ["quote", "buy", (w) => { w.marketData.quote = broken; }],
    ["bars", "buy", (w) => { w.marketData.ohlcv = broken; }],
    ["account", "buy", (w) => { w.broker.getAccount = broken; }],
    ["positions of a sell", "sell", (w) => { w.broker.getPositions = broken; }],
    ["positions of a capped buy", "buy", (w) => {
      w.context.maxPositionFraction = () => "0.1";
      w.broker.getPositions = broken;
    }],
    ["limit", "buy", (w) => {
      w.context.maxPositionFraction = () => {
        throw new Error("source unreachable");
      };
    }],
  ];
  for (const [name, action, breakIt] of cases) {
    const world = setup();
    setTickerState(world.db, { ticker: "AAPL", state: { decision: { action } } });
    breakIt(world);
    await assert.rejects(currentDraft(world.context, "AAPL"), /source unreachable/, name);
    await assert.rejects(call(world.context, "pm", "read_draft", { ticker: "AAPL" }), /source unreachable/, name);
  }
});

test("a write is saved when the draft cannot be computed, and the agent reads why", async () => {
  const { db, marketData, context } = setup();
  marketData.quote = async () => {
    throw new Error("vendor down");
  };
  const args = { ticker: "AAPL", direction: "buy", conviction: 0.8 };
  const answer = await call(context, "technical_analyst", "suggest", args);
  assert.equal(answer.draft_error, "vendor down");
  assert.ok(JSON.parse(getTickerState(db, "AAPL")!.state_json).suggestions.technical_analyst);
});

test("a deferred buy with an unreadable price is deferred without an entry, and says so", async () => {
  const { db, marketData, context } = setup();
  const proposal = { ticker: "AAPL", direction: "buy", conviction: 0.8, reason: "Trend" };
  const { id } = await call(context, "ticker:AAPL", "submit_proposal", proposal);
  marketData.quote = async () => {
    throw new Error("vendor down");
  };
  const decision = { proposal_id: id, action: "defer", reason: "Wait", when: "2026-06-10T10:00:00Z" };
  const done = await call(context, "portfolio_manager", "decide_proposal", decision);
  assert.deepEqual(done, { id, status: "deferred", draft_error: "vendor down" });
  assert.equal(db.get("SELECT proposed_entry FROM proposals")!.proposed_entry, null);
});

test("an unreadable ticker state is an error, not an empty one", async () => {
  const { db, context } = setup();
  setTickerState(db, { ticker: "AAPL", state: "{not json" });
  await assert.rejects(call(context, "pm", "read_state", { ticker: "AAPL" }), SyntaxError);
});
