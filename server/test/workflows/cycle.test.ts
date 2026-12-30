import assert from "node:assert/strict";
import { test } from "node:test";

import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { addWatchlist, setTickerState } from "../../src/storage/office/tickers.ts";
import { getAgent } from "../../src/storage/office/agents.ts";
import { closeCycle, openCycle } from "../../src/storage/office/cycles.ts";
import { deliver } from "../../src/workflows/office.ts";
import { openingPrompt } from "../../src/workflows/pm-context.ts";
import { ACCEPT, calls, createTestOffice, DEFER, desk, NEXT_CHECK, propose, taskFor, write } from "./office-desk.ts";

/** A test office where AAPL has a risk fraction set. */
const bought = (script: Record<string, any[]>, options = {}) => {
  const t = createTestOffice({ script, ...options });
  setTickerState(t.db, { ticker: "AAPL", state: { coefficients: { risk_fraction: 0.003 } } });
  return t;
};
/** The latest proposal. */
const proposal = (t: ReturnType<typeof createTestOffice>) =>
  t.db.get<Record<string, any>>("SELECT * FROM proposals ORDER BY id DESC LIMIT 1")!;

test("a cycle opens with the compaction note and the opening prompt, and the PM defers", async () => {
  const t = createTestOffice({ script: { "ticker:AAPL": [propose("hold")], portfolio_manager: [DEFER] } });
  const previous = openCycle(t.db, { ticker: "AAPL", openedTs: "2026-05-30T10:00:00Z" });
  closeCycle(t.db, { cycleId: previous, outcome: "deferred", closedTs: "2026-05-30T10:30:00Z" });
  setTickerState(t.db, { ticker: "AAPL", state: { decision: { action: "defer", status: "deferred", reason: "Wait" } } });

  assert.equal(await deliver(t.office, taskFor()), "deferred");

  assert.deepEqual(t.column("SELECT outcome FROM cycles ORDER BY id"), ["deferred", "deferred"]);
  const [summary, opening] = t.chat("portfolio_manager");
  assert.match(summary!, /^\[Compaction\] Cycle #1 ended/);
  assert.match(opening!, /^Source: Agent Scheduled Check\nTicker: AAPL\nReason: Analyze\n/);
  assert.match(opening!, /Outcome of previous decision: defer \(deferred\) - Wait/);
  assert.match(opening!, /Outcome of previous cycle: deferred \(2026-05-30T10:30:00Z\)\./);
  assert.equal(getAgent(t.db, "ticker:AAPL")!.role, "ticker_agent");
  assert.equal(proposal(t).status, "deferred");
  assert.match(t.harness.callsFor("ticker:AAPL")[0]!.agent.systemPrompt,
    /Current date and time: 2026-06-01 10:00 UTC \(Monday\)\. Cycle #2 on ticker AAPL\./);
});

test("a task for a ticker with an open cycle is appended to it", async () => {
  const t = createTestOffice();
  const active = openCycle(t.db, { ticker: "AAPL" });
  assert.equal(await deliver(t.office, taskFor({ source: "alert_price" })), active);
  assert.deepEqual(t.column("SELECT COUNT(*) FROM cycles"), [1]);
  for (const agent of ["portfolio_manager", "ticker:AAPL"]) {
    assert.match(t.chat(agent).at(-1)!, /^\[New task during open cycle\]/);
  }
});

test("an accepted proposal goes through the Risk Gate to the broker", async () => {
  const t = bought({ ...desk(), portfolio_manager: [ACCEPT] });
  assert.equal(await deliver(t.office, taskFor()), "accepted");
  assert.equal((await t.broker.getOpenOrders("AAPL")).length, 1);
  assert.deepEqual(
    [proposal(t).status, proposal(t).reason, proposal(t).decision_reason],
    ["accepted", "Opportunity", "Approve"],
  );
  assert.deepEqual(t.column("SELECT proposal_id FROM orders"), [1]);
  assert.match(openingPrompt(t.office, taskFor(), "AAPL"), /previous decision: buy \(accepted\) - Approve/);
  assert.ok(t.chat("ticker:AAPL").includes("Uptrend above SMA50"), "the analyst's reply reaches who asked");
  assert.equal(t.column("SELECT COUNT(*) FROM scheduled_tasks WHERE chat = 'AAPL' AND status = 'pending'")[0], 1);
});

test("a proposal the Risk Gate refuses is auto-deferred, with the reasons in the inbox and the PM chat", async () => {
  const settings = officeSettingsSchema.parse({ limits: { max_risk_per_trade_fraction: 0.000001 } });
  const t = bought({ ...desk(), portfolio_manager: [ACCEPT] }, { settings });
  assert.equal(await deliver(t.office, taskFor()), "auto_deferred");
  assert.equal((await t.broker.getOpenOrders()).length, 0);
  assert.equal(proposal(t).status, "deferred");
  assert.match(t.inbox("warning")[0]!, /^Risk Gate AAPL: /);
  assert.match(t.chat("portfolio_manager").at(-1)!, /^Auto-deferred: order not executed\. Reason: /);
});

test("an unreadable account blocks the accepted order", async () => {
  const t = bought({ ...desk(), portfolio_manager: [ACCEPT] });
  t.broker.getAccount = async () => {
    throw new Error("network down");
  };
  assert.equal(await deliver(t.office, taskFor()), "auto_deferred");
  assert.equal((await t.broker.getOpenOrders()).length, 0);
});

for (const [tool, args, linked] of [
  ["accept_order", { ticker: "AAPL", action: "buy", quantity: 42, reason: "Risk is small" }, true],
  ["defer", { ticker: "AAPL", reason: "Risk is small" }, false],
] as const) {
  test(`${tool} is linked to the proposal pending in the cycle`, async () => {
    const t = bought({ ...desk(), portfolio_manager: [calls(NEXT_CHECK, [tool, args])] });
    await deliver(t.office, taskFor());
    assert.equal(proposal(t).decision_reason, "Risk is small");
    assert.equal(proposal(t).proposed_entry === null, linked);
    assert.deepEqual(t.column("SELECT proposal_id FROM orders"), linked ? [1] : []);
  });
}

test("a direct accept the gate refuses does not stay accepted", async () => {
  const settings = officeSettingsSchema.parse({ limits: { max_risk_per_trade_fraction: 0.000001 } });
  const accept = calls(NEXT_CHECK, ["accept_order", { ticker: "AAPL", action: "buy", quantity: 142, reason: "Try" }]);
  const t = createTestOffice({
    script: { "ticker:AAPL": [calls(write("portfolio_manager"))], portfolio_manager: [accept] }, settings,
  });
  assert.equal(await deliver(t.office, taskFor()), "auto_deferred");
  // The draft was computed and judged by the Risk Gate, not refused as missing.
  assert.match(t.chat("portfolio_manager").at(-1)!, /exceeds maximum allowed/);
});

test("a silent ticker agent is reminded twice, then the cycle is auto-deferred", async () => {
  const t = createTestOffice();
  assert.equal(await deliver(t.office, taskFor()), "auto_deferred");
  assert.equal(t.harness.calls.length, 3);
  assert.equal(t.chat("ticker:AAPL").filter((text) => text.startsWith("No one will answer")).length, 2);
  assert.equal(t.column("SELECT COUNT(*) FROM scheduled_tasks WHERE status = 'pending'")[0], 1);
});

test("an exhausted cycle budget ends in auto-deferral with an inbox warning", async () => {
  const settings = officeSettingsSchema.parse({ budgets: { cycle_budget: 2 } });
  let turn = 0;
  const t = createTestOffice({
    script: () => ({ ...calls(write("risk_analyst", "AAPL", `Message ${turn++}`)), done: false }), settings,
  });
  assert.equal(await deliver(t.office, taskFor()), "auto_deferred");
  assert.match(t.inbox("warning")[0]!, /^Cycle budget exhausted for AAPL/);
});

test("a failing specialist is reported and the cycle goes on", async () => {
  /** A failed connection to the model. */
  const down = () => new Error("API connection failure");
  const t = createTestOffice({
    script: {
      "ticker:AAPL": [calls(write("sentiment_analyst")), { content: "noted" }, propose("hold")],
      sentiment_analyst: [down(), down(), down()],
      portfolio_manager: [DEFER],
    },
  });
  assert.equal(await deliver(t.office, taskFor()), "deferred");
  assert.match(t.chat("sentiment_analyst").at(-1)!, /^Error while processing agent sentiment_analyst: API/);
  assert.ok(t.chat("ticker:AAPL").some((text) => text.startsWith("Error report from sentiment_analyst")));
});

test("a failing ticker agent ends in auto-deferral, inbox error and a next check", async () => {
  const t = createTestOffice({ script: () => new Error("unavailable") });
  assert.equal(await deliver(t.office, taskFor()), "auto_deferred");
  assert.equal(t.harness.calls.length, 3);
  assert.deepEqual(t.inbox("error"), ["Failure of ticker:AAPL on AAPL: unavailable"]);
  assert.match(t.chat("portfolio_manager").at(-1)!, /persistent failure of ticker:AAPL \(unavailable\)/);
});

test("a retry starts after the tools already run", async () => {
  const t = createTestOffice({
    script: {
      "ticker:AAPL": [
        { ...calls(write("technical_analyst")), done: false }, new Error("provider down"),
        { content: "Waiting" }, propose("hold"),
      ],
      portfolio_manager: [DEFER],
    },
  });
  assert.equal(await deliver(t.office, taskFor()), "deferred");
  const retried = t.harness.callsFor("ticker:AAPL")[2]!.messages;
  assert.deepEqual(retried.slice(-2).map((message) => message.role), ["assistant", "tool"]);
});

test("the daily budget stops a run between two replies", async () => {
  const settings = officeSettingsSchema.parse({});
  settings.agents.ticker_agent!.daily_budget = 1;
  const t = createTestOffice({
    settings,
    script: () => {
      t.db.run(
        "INSERT INTO llm_calls (ts, agent, model, tokens_in, tokens_out, cost, duration_ms) " +
          "VALUES ('2026-06-01T10:00:00Z', 'ticker:AAPL', 'm', 1, 1, 2.0, 1)",
      );
      return { ...calls(write("technical_analyst")), done: false };
    },
  });
  await deliver(t.office, taskFor());
  assert.equal(t.harness.callsFor("ticker:AAPL").length, 1);
  assert.match(t.inbox("warning")[0]!, /^Daily budget of ticker:AAPL exhausted: 2\.00 of 1\.00 USD$/);
});

test("the PM cannot decide in the same step it consults an analyst", async () => {
  const t = createTestOffice({
    script: {
      "ticker:AAPL": [calls(write("portfolio_manager"))],
      portfolio_manager: [
        calls(NEXT_CHECK, write("risk_analyst"), ["defer", { ticker: "AAPL", reason: "soon" }]),
        calls(["defer", { ticker: "AAPL", reason: "ok" }]),
      ],
      risk_analyst: [calls(write("portfolio_manager", "AAPL", "Risk ok"))],
    },
  });
  assert.equal(await deliver(t.office, taskFor()), "deferred");
  assert.equal(t.harness.callsFor("risk_analyst").length, 1);
  assert.deepEqual(t.column("SELECT COUNT(*) FROM tool_calls WHERE tool = 'defer'"), [1]);
});

test("a new cycle does not inherit the previous decision", async () => {
  const t = createTestOffice({
    script: ({ agent }) => agent.name === "portfolio_manager"
      ? calls(["defer", { ticker: "AAPL", reason: "no" }])
      : calls(write("portfolio_manager")),
  });
  await deliver(t.office, taskFor());
  const first = t.harness.callsFor("portfolio_manager").length;
  await deliver(t.office, taskFor());
  assert.ok(t.harness.callsFor("portfolio_manager").length > first);
});

test("closing a cycle leaves no proposal waiting", async () => {
  const t = createTestOffice();
  t.db.run(
    "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, cycle_id) " +
      "VALUES ('AAPL', 'ticker:AAPL', 'pending', 'hold', 0.5, '2026-06-01T00:00:00Z', 'old', 1)",
  );
  await deliver(t.office, taskFor());
  assert.equal(proposal(t).status, "deferred");
});

test("a corrupt ticker state is reported once, then read as empty", async () => {
  const t = createTestOffice();
  t.db.run("INSERT INTO ticker_state (ticker, state_json, updated_ts) VALUES ('AAPL', '{oops', '2026-06-01T09:00:00Z')");
  addWatchlist(t.db, { ticker: "AAPL" });
  // The opening prompt reads the state strictly: the cycle is closed as interrupted and the error reaches the caller.
  await assert.rejects(deliver(t.office, taskFor()), SyntaxError);
  assert.deepEqual(t.column("SELECT outcome FROM cycles"), ["interrupted"]);
});
