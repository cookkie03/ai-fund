/** Proposals, the Portfolio Manager's decisions and the future check they require. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decideProposal } from "../../src/tools/portfolio-manager.ts";
import { listMessages, appendMessage, getOrCreateChat } from "../../src/storage/office/agents.ts";
import { dueScheduledTasks, getScheduledTask, openCycle } from "../../src/storage/office/cycles.ts";
import { getTickerState } from "../../src/storage/office/tickers.ts";
import { currentDraft } from "../../src/tools/drafting.ts";
import { call, setup } from "./fakes.ts";

const PROPOSAL = { ticker: "AAPL", direction: "buy", conviction: 0.8, reason: "Trend" };

test("a proposal places no order; the Portfolio Manager defers it once", async () => {
  const { db, context } = setup();
  const { id } = await call(context, "ticker:AAPL", "submit_proposal", PROPOSAL);
  assert.equal(db.all("SELECT * FROM orders").length, 0);
  const decision = { proposal_id: id, action: "defer", reason: "Wait", when: "2026-06-10T10:00:00Z" };
  assert.deepEqual(await call(context, "portfolio_manager", "decide_proposal", decision), { id, status: "deferred" });

  const [decided] = await call(context, "portfolio_manager", "read_proposals", { status: null });
  assert.deepEqual([decided.status, decided.reason, decided.decision_reason], ["deferred", "Trend", "Wait"]);
  const entry = (await currentDraft(context, "AAPL")).draft.entry;
  assert.ok(entry > 0);
  assert.equal(decided.proposed_entry, entry);
  assert.equal(dueScheduledTasks(db, "2026-06-11T00:00:00Z").length, 1);
  await assert.rejects(call(context, "portfolio_manager", "decide_proposal", decision), /not pending/);
});

test("a defer needs a future date with a time zone", async () => {
  const { context } = setup();
  const { id } = await call(context, "ticker:AAPL", "submit_proposal", PROPOSAL);
  /** Defers the proposal until this time. */
  const defer = (when: string | null) =>
    call(context, "portfolio_manager", "decide_proposal", { proposal_id: id, action: "defer", reason: "Wait", when });
  await assert.rejects(defer(null), /requires a future check date/);
  await assert.rejects(defer("2026-06-10T10:00:00"), /timezone/);
  await assert.rejects(defer("2026-05-01T10:00:00Z"), /in the future/);
  await assert.rejects(defer("next week"), /Invalid ISO/);
});

test("accept needs the proposal's own cycle, and a buy or sell", async () => {
  const { db, context } = setup();
  const cycleId = openCycle(db, { ticker: "AAPL" });
  for (const agent of ["technical_analyst", "risk_analyst"]) {
    const chatId = getOrCreateChat(db, "ticker:AAPL", "AAPL");
    appendMessage(db, { chatId, author: agent, text: "My view", cycleId });
  }
  const { id } = await call(context, "ticker:AAPL", "submit_proposal", PROPOSAL, { cycleId });
  const accept = { proposal_id: id, action: "accept", reason: "Good" };
  await assert.rejects(call(context, "portfolio_manager", "decide_proposal", accept), /supervised cycle/);
  await assert.rejects(
    call(context, "portfolio_manager", "decide_proposal", accept, { cycleId: cycleId + 1 }), /supervised cycle/,
  );
  const done = await call(context, "portfolio_manager", "decide_proposal", accept, { cycleId });
  assert.equal(done.status, "accepted");
});

test("in a cycle a trade proposal waits for the technical and risk analysts", async () => {
  const { db, context } = setup();
  const cycleId = openCycle(db, { ticker: "AAPL" });
  /** Submits a proposal from the ticker agent. */
  const submit = (direction: string) =>
    call(context, "ticker:AAPL", "submit_proposal", { ...PROPOSAL, direction }, { cycleId });
  await assert.rejects(submit("buy"), /from risk_analyst, technical_analyst/);
  await call(context, "ticker:AAPL", "send_message",
    { to_agent: "risk_analyst", ticker_or_theme: "AAPL", text: "Bear case?" }, { cycleId });
  await assert.rejects(submit("hold"), /Await specialist reply: risk_analyst/);
  appendMessage(db, { chatId: getOrCreateChat(db, "risk_analyst", "AAPL"), author: "risk_analyst", text: "Ok", cycleId });
  await submit("hold");
  await assert.rejects(submit("hold"), /already has an open proposal/);
});

test("the Portfolio Manager can ask the ticker agent", async () => {
  const { db, context } = setup();
  const { id } = await call(context, "ticker:AAPL", "submit_proposal", PROPOSAL);
  await call(context, "portfolio_manager", "decide_proposal", { proposal_id: id, action: "ask", reason: "Clarify margins" });
  const messages = listMessages(db, getOrCreateChat(db, "ticker:AAPL", "AAPL"));
  assert.ok(messages.some((m) => m.text === "Clarify margins" && m.author === "portfolio_manager"));
});

test("accept_order and defer require a scheduled check", async () => {
  const { db, context } = setup();
  /** Calls a tool as the Portfolio Manager. */
  const pm = (name: string, args: object) => call(context, "pm", name, args);
  const { quantity } = (await currentDraft(context, "AAPL", { side: "buy", quantity: null })).draft;
  const order = { ticker: "AAPL", action: "buy", quantity, reason: "Valuation attractive" };
  await assert.rejects(pm("accept_order", order), /requires a future scheduled task/);
  await assert.rejects(pm("defer", { ticker: "AAPL", reason: "More data" }), /requires a future scheduled task/);

  const check = await pm("schedule_next_check", { ticker: "aapl", when: "2026-06-06T10:00:00Z", note: "Earnings" });
  assert.equal(getScheduledTask(db, check.task_id)!.chat, "AAPL");
  assert.equal((await pm("accept_order", order)).status, "accepted");
  const state = JSON.parse(getTickerState(db, "AAPL")!.state_json);
  assert.deepEqual([state.decision.action, state.decision.reason], ["buy", "Valuation attractive"]);
});

test("the Portfolio Manager accepts only the order it has seen (#179)", async () => {
  const { db, marketData, context } = setup();
  /** Calls a tool on AAPL as the Portfolio Manager. */
  const pm = (name: string, args = {}) => call(context, "pm", name, { ticker: "AAPL", ...args });
  await pm("schedule_next_check", { when: "2026-06-06T10:00:00Z" });
  // Every analyst says hold: the draft is empty until a side is asked for.
  assert.equal((await pm("read_draft")).draft, null);
  const seen = (await pm("read_draft", { action: "buy" })).draft;

  const accept = { action: "buy", reason: "Good" };
  const other = pm("accept_order", { ...accept, quantity: seen.quantity + 3 });
  await assert.rejects(other, new RegExp(`but for ${seen.quantity}: entry ${seen.entry}`));
  assert.equal(JSON.parse(getTickerState(db, "AAPL")?.state_json ?? "{}").decision, undefined);
  assert.deepEqual((await pm("accept_order", { ...accept, quantity: seen.quantity })).draft, seen);

  marketData.ohlcv = async () => [];
  await assert.rejects(pm("accept_order", { ...accept, quantity: seen.quantity }), /No buy draft can be computed/);
});

test("the draft read and the one accepted use the conviction of the proposal", async () => {
  const { context } = setup();
  await call(context, "ticker:AAPL", "submit_proposal", { ...PROPOSAL, conviction: 0.95 });
  assert.deepEqual(await currentDraft(context, "AAPL", { side: "buy", quantity: null }), await currentDraft(context, "AAPL"));
});

test("a sell is accepted only on an open position, and an unreadable broker is not 'no position'", async () => {
  const { broker, context } = setup();
  /** Calls a tool as the Portfolio Manager. */
  const pm = (name: string, args: object) => call(context, "pm", name, args);
  await pm("schedule_next_check", { ticker: "MSFT", when: "2026-06-04T10:00:00Z" });
  const sell = { ticker: "MSFT", action: "sell", quantity: 1, reason: "Take profits" };
  await assert.rejects(pm("accept_order", sell), /no open position found/);
  broker.getPositions = async () => {
    throw new Error("broker unreachable");
  };
  await assert.rejects(pm("accept_order", sell), /broker unreachable/);
});

test("a sell can be of part of the position, by proposal or by decision", async () => {
  const { db, broker, context } = setup();
  /** Calls a tool as the Portfolio Manager. */
  const pm = (name: string, args: object, caller = {}) => call(context, "pm", name, args, caller);
  broker.positions = [{
    symbol: "AAPL", qty: 10, market_value: 1500, cost_basis: 1500, avg_entry_price: 150, current_price: 150, unrealized_pl: 0,
  }];
  await pm("schedule_next_check", { ticker: "AAPL", when: "2026-06-04T10:00:00Z" });
  const sell = { ticker: "AAPL", action: "sell", reason: "Reduce" };
  assert.equal((await pm("accept_order", { ...sell, quantity: 4 })).draft.quantity, 4);
  assert.equal((await pm("accept_order", { ...sell, quantity: 10 })).draft.quantity, 10);
  await assert.rejects(pm("accept_order", { ...sell, quantity: 40 }), /not for 40 shares but for 10/);
  await assert.rejects(pm("accept_order", { ...sell, quantity: 2.5 }), /not for 2\.5 shares but for 10/);

  db.run("DELETE FROM ticker_state");
  const { id } = await call(context, "ticker:AAPL", "submit_proposal", { ...PROPOSAL, direction: "sell" });
  await decideProposal(context, { proposal_id: id, action: "accept", reason: "Reduce", sell_quantity: 3 }, "me");
  assert.equal((await pm("read_draft", { ticker: "AAPL" })).draft.quantity, 3);
});
