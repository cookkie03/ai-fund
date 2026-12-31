/** The search over closed trades and their reviews. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeTrade, insertOrder, insertTrade } from "../../src/storage/office/orders.ts";
import { insertTradeReview } from "../../src/storage/office/reviews.ts";
import type { DecisionQuality } from "../../src/storage/office/reviews.ts";
import type { ExitReason } from "../../src/storage/office/orders.ts";
import { toolsFor } from "../../src/tools/environment.ts";
import { call, setup } from "./fakes.ts";

type World = ReturnType<typeof setup>;

/** A trade of 10 shares opened at 100 with the stop at 90, closed on `day` of June (null: still open). */
function addTrade(
  { db }: World, ticker: string, day: number | null, exitPrice: number | null, reason: ExitReason | null,
  quality?: DecisionQuality, lesson: string | null = null,
): number {
  const orderId = insertOrder(db, {
    ticker, side: "buy", draft: {}, draftHash: "h", approvalStatus: "auto", clientOrderId: `${ticker}-${day}`,
    status: "filled", createdTs: "2026-05-01T10:00:00Z",
  });
  const trade = insertTrade(db, {
    ticker, entryOrderId: orderId, entryPrice: 100, qty: 10, openedTs: "2026-05-01T10:00:00Z", initialStop: 90,
  });
  if (day !== null) {
    const closedTs = `2026-06-${String(day).padStart(2, "0")}T10:00:00Z`;
    closeTrade(db, { tradeId: trade, exitPrice, exitReason: reason!, closedTs });
  }
  if (quality) {
    const evidence = { known_until: "2026-05-01T10:00:00Z" };
    insertTradeReview(db, { tradeId: trade, author: `ticker:${ticker}`, decisionQuality: quality, reasoning: "Why", lesson, evidence });
  }
  return trade;
}

/** A test setup with some closed trades. */
function history() {
  const world = setup();
  addTrade(world, "AAPL", 1, 110, "tp", "good", "Lesson one");
  addTrade(world, "AAPL", 2, 90, "sl", "good", "Lesson two");
  addTrade(world, "AAPL", 3, 105, "pm_sell", "poor", "Lesson three");
  addTrade(world, "AAPL", 4, 115, "tp", "mixed", "Lesson four");
  addTrade(world, "AAPL", 5, null, "reconciled_unknown", "not_assessable");
  addTrade(world, "MSFT", 6, 95, "sl");
  addTrade(world, "MSFT", null, null, null);
  /** Searches the past trades. */
  const search = (args: object) => call(world.context, "portfolio_manager", "search_trades", args);
  return { ...world, search };
}

test("search filters closed trades", async () => {
  const { search } = history();
  const cases: [object, number[]][] = [
    [{}, [6, 5, 4, 3, 2, 1]],
    [{ ticker: "aapl", result: "loss" }, [2]],
    [{ ticker: "AAPL", result: "win", exit_reason: "tp" }, [4, 1]],
    [{ closed_from: "2026-06-03", closed_to: "2026-06-05" }, [5, 4, 3]],
    [{ ticker: "NVDA" }, []],
  ];
  for (const [filters, expected] of cases) {
    const found = await search(filters);
    assert.deepEqual(found.trades.map((trade: { trade_id: number }) => trade.trade_id), expected);
  }
});

test("search returns short rows, and the detail of one trade", async () => {
  const { db, search } = history();
  const [row] = (await search({ ticker: "AAPL", exit_reason: "sl" })).trades;
  assert.deepEqual([row.pnl, row.multiple_of_initial_risk, row.lesson], [-100, -1, "Lesson two"]);
  assert.ok(!("reasoning" in row) && !("luca_opinion" in row));
  const [unreviewed] = (await search({ ticker: "MSFT" })).trades;
  assert.deepEqual([unreviewed.decision_quality, unreviewed.lesson], ["to be reviewed", null]);

  const [detail] = (await search({ trade_id: 2 })).trades;
  assert.deepEqual([detail.reviews[0].reasoning, detail.agent_reason], ["Why", "not recorded"]);
  const [unknown] = (await search({ trade_id: 5 })).trades;
  assert.deepEqual([unknown.pnl, unknown.exit_price], ["unknown", "unknown"]);

  db.run("DELETE FROM trade_reviews WHERE trade_id = 4");
  insertTradeReview(db, {
    tradeId: 4, author: "luca", decisionQuality: "poor", reasoning: "Why", lesson: 'Halve the "size"', evidence: {},
    ts: "2026-06-06T10:00:00Z",
  });
  const [signed] = (await search({ trade_id: 4 })).trades;
  assert.deepEqual([signed.lesson, signed.reviews], [null, []]);
  assert.equal(signed.luca_opinion, 'Luca\'s opinion (2026-06-06), decision poor: "Halve the \\"size\\""');
});

test("search returns at most twenty rows and says how many there are", async () => {
  const world = history();
  for (let day = 1; day <= 25; day++) addTrade(world, "NVDA", day, 101, "tp");
  const found = await world.search({ ticker: "NVDA" });
  assert.deepEqual([found.trades.length, found.found], [20, 25]);
});

test("nobody writes lessons by hand", () => {
  const { context } = setup();
  for (const agent of ["ticker:AAPL", "portfolio_manager", "risk_analyst"]) {
    assert.ok(!toolsFor(context, agent).some((tool) => tool.name.includes("write_lesson")));
  }
});
