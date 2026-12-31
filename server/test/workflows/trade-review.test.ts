import assert from "node:assert/strict";
import { test } from "node:test";

import type { ScriptStep } from "../../src/agents/scripted-harness.ts";
import { dec } from "../../src/decimal.ts";
import { recordExitFill } from "../../src/execution/trade-exits.ts";
import type { ExitReason } from "../../src/storage/office/orders.ts";
import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { registerAgent } from "../../src/storage/office/agents.ts";
import { openCycle } from "../../src/storage/office/cycles.ts";
import { insertTradeReview } from "../../src/storage/office/reviews.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";
import { settled } from "../../src/workflows/context.ts";
import { runOnce } from "../../src/workflows/office.ts";
import { queueMissingTradeReviews } from "../../src/workflows/trade-review.ts";
import { calls, createTestOffice } from "./office-desk.ts";

const ENTRY = "2026-06-01T10:00:00Z";
const NOW = new Date("2026-06-08T15:00:00Z");
const verdict = calls(["judge_decision", { decision_quality: "good", reasoning: "Levels matched — then" }]);
const lesson = calls(["record_lesson", { lesson: "Wait for the competitor" }]);

/** An AAPL trade opened at 150 from a proposal, with something known before and something learned after. */
function trade() {
  const db = openOfficeDb(":memory:");
  db.run("UPDATE schema_version SET applied_at = '2026-05-01T00:00:00Z'");
  registerAgent(db, { name: "ticker:AAPL", role: "ticker_agent" });
  const cycle = openCycle(db, { ticker: "AAPL", openedTs: "2026-06-01T09:00:00Z" });
  db.run("UPDATE cycles SET status = 'closed'");
  db.run(
    "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, decision_reason, " +
      "cycle_id) VALUES ('AAPL', 'ticker:AAPL', 'accepted', 'buy', 0.8, ?, 'KNOWN trend', 'KNOWN approval', ?)",
    ENTRY, cycle,
  );
  for (const [version, ts, word] of [[1, "2026-06-01T09:30:00Z", "KNOWN"], [2, "2026-06-03T09:30:00Z", "LATER"]]) {
    db.run(
      "INSERT INTO dossier_versions VALUES ('AAPL', ?, ?, 'ticker:AAPL', '[]', ?)",
      version!, ts!, JSON.stringify({ version, thesis: { pro: [`${word} margins`] } }),
    );
  }
  db.run("INSERT INTO chats (agent, topic, created_at) VALUES ('ticker:AAPL', 'AAPL', ?)", ENTRY);
  for (const [ts, text] of [["2026-06-01T09:40:00Z", "KNOWN risk"], ["2026-06-01T10:00:01Z", "LATER risk"]]) {
    db.run(
      "INSERT INTO messages (chat_id, author, ts, text, kind, cycle_id) VALUES (1, 'risk_analyst', ?, ?, 'original', ?)",
      ts!, text!, cycle,
    );
  }
  db.run(
    "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, created_ts, " +
      "proposal_id) VALUES ('AAPL', 'buy', '{\"entry\":\"150\",\"stop\":\"140\"}', 'h', 'auto', 'c1', 'filled', ?, 1)",
    ENTRY,
  );
  db.run(
    "INSERT INTO trades (ticker, entry_order_id, entry_price, qty, opened_ts, initial_stop, stop_price) " +
      "VALUES ('AAPL', 1, 150, 10, '2026-06-01T10:05:00Z', 140, 140)",
  );
  return db;
}

/** A test office whose model answers with a verdict and a lesson. */
function reviewer(db = trade(), replies: (ScriptStep | Error)[] = [verdict, lesson], now = NOW) {
  return createTestOffice({ db, now, script: { "ticker:AAPL": replies } });
}

/** Closes the trade with this exit price and reason. */
function close(t: ReturnType<typeof reviewer>, price: string | null = "163.21", reason: ExitReason = "tp") {
  recordExitFill(t.office.flow.trades, {
    tradeId: 1, exitPrice: price === null ? null : dec(price), exitReason: reason, ts: "2026-06-08T14:00:00Z",
  });
}

/** Runs the scheduler once and waits for the work to finish. */
async function pass(t: ReturnType<typeof reviewer>, now = t.time.now) {
  t.time.now = now;
  await runOnce(t.office, now);
  await settled(t.office);
}
/** The saved trade reviews. */
const reviews = (t: ReturnType<typeof reviewer>) => t.db.all<Record<string, any>>("SELECT * FROM trade_reviews");
/** The statuses of the trade review tasks. */
const taskStatuses = (t: ReturnType<typeof reviewer>) =>
  t.column("SELECT status FROM scheduled_tasks WHERE source = 'trade_review' ORDER BY id");
/** All the text the model was shown on one call. */
const seen = (t: ReturnType<typeof reviewer>, i: number) =>
  t.harness.calls[i]!.messages.map((message) => message.content).join("");

test("a closed trade gets one review, the decision judged before the result is shown", async () => {
  const t = reviewer();
  close(t);
  await pass(t);

  const [review] = reviews(t);
  assert.deepEqual(
    [review!.trade_id, review!.author, review!.decision_quality, review!.lesson],
    [1, "ticker:AAPL", "good", "Wait for the competitor"],
  );
  const evidence = JSON.parse(review!.evidence_json);
  assert.deepEqual([evidence.proposal_id, evidence.dossier_version, evidence.known_until], [1, 1, ENTRY]);
  assert.ok(t.events.since(0).some((event) => event.type === "trade.reviewed"));

  const first = seen(t, 0);
  for (const known of ["KNOWN trend", "KNOWN approval", "KNOWN margins", "KNOWN risk", "140"]) {
    assert.ok(first.includes(known), known);
  }
  for (const later of ["LATER", "163.21", "132.1", "2026-06-08"]) assert.ok(!first.includes(later), later);
  for (const fact of ["163.21", "132.1", "1.32", '{"decision_quality": "good", "reasoning": "Levels matched \\u2014 then"}']) {
    assert.ok(seen(t, 1).includes(fact), fact);
  }
  assert.deepEqual(t.harness.calls.map((call) => call.tools.map((tool) => tool.name)),
    [["judge_decision"], ["record_lesson"]]);
});

for (const [name, failure] of [
  ["provider down", new Error("provider down")],
  ["no tool call", { content: "It was a good trade" }],
] as const) {
  test(`a failed review (${name}) is retried later`, async () => {
    const db = trade();
    const t = reviewer(db, [verdict, failure]);
    close(t);
    await pass(t);
    assert.equal(reviews(t).length, 0); // the verdict alone is not a review
    assert.deepEqual(taskStatuses(t), ["pending"]);
    assert.match(t.inbox("warning")[0]!, /^Review of closed trade #1 on AAPL failed and will be retried/);

    const early = reviewer(db);
    await pass(early);
    assert.equal(early.harness.calls.length, 0);
    await pass(early, new Date(NOW.getTime() + 5 * 60_000));
    assert.equal(reviews(early).length, 1);
  });
}

test("after a crash the review is queued again once", async () => {
  const t = reviewer();
  close(t);
  t.db.run("UPDATE scheduled_tasks SET status = 'delivered'"); // the process died during the review
  queueMissingTradeReviews(t.office);
  queueMissingTradeReviews(t.office);
  assert.deepEqual(taskStatuses(t), ["delivered", "pending"]);
  await pass(t);
  assert.equal(reviews(t).length, 1);
  queueMissingTradeReviews(t.office);
  assert.equal(taskStatuses(t).length, 2);
});

test("an unknown exit, or no thesis and proposal, is not assessable and asks no model", async () => {
  const unknown = reviewer();
  close(unknown, null, "reconciled_unknown");
  await pass(unknown);
  assert.match(reviews(unknown)[0]!.reasoning, /exit price is unknown/);

  const bare = reviewer();
  bare.db.run("UPDATE orders SET proposal_id = NULL");
  bare.db.run("DELETE FROM dossier_versions");
  close(bare);
  await pass(bare);
  assert.equal(reviews(bare)[0]!.decision_quality, "not_assessable");
  assert.equal(unknown.harness.calls.length + bare.harness.calls.length, 0);
});

test("a spent daily budget postpones the review", async () => {
  const t = reviewer();
  t.office.settings = officeSettingsSchema.parse({ agents: { ticker_agent: { daily_budget: 1 } } });
  t.db.run(
    "INSERT INTO llm_calls (ts, agent, model, tokens_in, tokens_out, cost, duration_ms) " +
      "VALUES ('2026-06-08T01:00:00Z', 'ticker:AAPL', 'm', 1, 1, 2.0, 1)",
  );
  close(t);
  await pass(t);
  assert.equal(t.harness.calls.length, 0);
  assert.deepEqual(taskStatuses(t), ["pending"]);
});

test("the agent never sees Luca's review of the trade it judges", async () => {
  const t = reviewer();
  close(t);
  insertTradeReview(t.db, {
    tradeId: 1, author: "luca", decisionQuality: "poor", reasoning: "SECRET", lesson: "SECRET", evidence: {},
  });
  await pass(t);
  assert.equal(t.harness.calls.length, 2);
  assert.ok(!(seen(t, 0) + seen(t, 1)).includes("SECRET"));
});
