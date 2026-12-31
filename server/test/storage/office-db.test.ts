import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { test } from "node:test";
import { type NewEvent, openOfficeDb } from "../../src/storage/office-db.ts";
import { appendMessage, compactChat, getChat, getOrCreateChat, listMessages, setAgentStatus } from "../../src/storage/office/agents.ts";
import * as bridge from "../../src/storage/office/bridge.ts";
import * as cycles from "../../src/storage/office/cycles.ts";
import { logLlmCall, logToolCall } from "../../src/storage/office/logs.ts";
import * as news from "../../src/storage/office/news.ts";
import * as orders from "../../src/storage/office/orders.ts";
import * as reviews from "../../src/storage/office/reviews.ts";
import * as tickers from "../../src/storage/office/tickers.ts";
import * as versions from "../../src/storage/office/versions.ts";
import { newPath } from "./fixtures/office.ts";

/** A new empty database in memory. */
const open = () => openOfficeDb(":memory:");

/** A test database with recorded events. */
function withEvents() {
  const db = open();
  const events: NewEvent[] = [];
  db.eventLog = { append: (event) => events.push(event) };
  return { db, events };
}

/** Adds a test order. */
function addOrder(db: ReturnType<typeof open>, clientOrderId = "order-001") {
  return orders.insertOrder(db, {
    ticker: "AAPL", side: "buy", draft: { entry: 100 }, draftHash: "h", approvalStatus: "auto",
    clientOrderId, status: "SUBMITTED",
  });
}

test("a chat is created once and compaction keeps the originals", () => {
  const db = open();
  const chatId = getOrCreateChat(db, "pm", "AAPL");
  assert.equal(getOrCreateChat(db, "pm", "AAPL"), chatId);
  assert.equal(getChat(db, chatId)?.topic, "AAPL");
  const first = appendMessage(db, { chatId, author: "pm", text: "Open analysis" });
  appendMessage(db, { chatId, author: "technical", text: "Bullish setup" });
  compactChat(db, { chatId, summaryText: "Confirmed" });
  const messages = listMessages(db, chatId);
  assert.equal(messages[0]?.id, first);
  assert.deepEqual(messages.map((m) => m.kind), ["original", "original", "summary"]);
});

test("a task is due at its time, counts its attempts and gives up after the last one", () => {
  const db = open();
  const taskId = cycles.enqueueScheduledTask(db, {
    agent: "pm", chat: "AAPL", whenTs: "2026-11-18T10:00:00Z", source: "alert", reason: "Earnings", data: { day: "x" },
  });
  assert.equal(cycles.dueScheduledTasks(db, "2026-11-18T09:00:00Z").length, 0);
  assert.equal(cycles.dueScheduledTasks(db, "2026-11-18T10:05:00Z")[0]?.id, taskId);
  assert.equal(cycles.nextDueTs(db), "2026-11-18T10:00:00Z");
  assert.deepEqual(cycles.scheduledTaskData(db, "alert", '%"day": "x"%'), [{ day: "x" }]);
  const retry = { taskId, nextAttemptTs: "2026-11-18T11:00:00Z", maxAttempts: 2 };
  assert.equal(cycles.recordFailedDelivery(db, retry), false);
  assert.equal(cycles.nextDueTs(db), retry.nextAttemptTs);
  assert.equal(cycles.recordFailedDelivery(db, retry), true);
  assert.equal(cycles.cancelPendingTask(db, taskId), false);
  assert.equal(cycles.movePendingTask(db, taskId, retry.nextAttemptTs), false);
  cycles.markScheduledTask(db, { taskId, status: "delivered" });
  assert.equal(cycles.getScheduledTask(db, taskId)?.attempts, 3);
});

test("a closed cycle has its outcome and is no longer active", () => {
  const db = open();
  const cycleId = cycles.openCycle(db, { ticker: "NVDA", budgetUsed: { messages: 1 } });
  setAgentStatus(db, { agent: "pm", status: "working", currentTask: { cycle_id: cycleId } });
  assert.deepEqual(cycles.agentsWorkingOnCycle(db, cycleId), ["pm"]);
  assert.equal(cycles.getActiveCycle(db, "NVDA")?.id, cycleId);
  cycles.closeCycle(db, { cycleId, outcome: "accept" });
  const closed = cycles.getCycle(db, cycleId);
  assert.deepEqual([closed?.status, closed?.outcome, closed?.budget_used_json], ["closed", "accept", '{"messages":1}']);
  assert.equal(cycles.getActiveCycle(db, "NVDA"), null);
  assert.equal(cycles.countOpenCycles(db), 0);
});

test("invalid stored values are refused", () => {
  const db = open();
  const chatId = getOrCreateChat(db, "pm", "AAPL");
  const bad = "nope" as never;
  const cases: [() => unknown, RegExp][] = [
    [() => appendMessage(db, { chatId, author: "pm", text: "Hi", kind: bad }), /message kind/],
    [() => setAgentStatus(db, { agent: "pm", status: bad }), /agent status/],
    [() => cycles.markScheduledTask(db, { taskId: 1, status: bad }), /task status/],
    [() => orders.insertOrder(db, {
      ticker: "AAPL", side: "buy", draft: "{}", draftHash: "h", approvalStatus: bad, clientOrderId: "c", status: "S",
    }), /approval status/],
    [() => orders.updateOrderStatus(db, { orderId: 1, status: "S", approvalStatus: bad }), /approval status/],
    [() => orders.insertTrade(db, { ticker: "A", entryOrderId: 1, entryPrice: 1, qty: 1, exitReason: "reconciled_unknown" }), /exit reason/],
    [() => orders.closeTrade(db, { tradeId: 1, exitReason: bad }), /exit reason/],
    [() => bridge.updateBridgeConversation(db, { conversationId: 1, status: bad }), /conversation status/],
    [() => bridge.appendBridgeMessage(db, { conversationId: 1, author: "a", kind: bad, text: "t" }), /message kind/],
  ];
  for (const [call, message] of cases) assert.throws(call, message);
});

test("an order keeps what an update does not mention", () => {
  const db = open();
  const orderId = addOrder(db);
  assert.equal(orders.getOrderByClientId(db, "order-001")?.id, orderId);
  orders.updateOrderStatus(db, { orderId, status: "filled", brokerOrderId: "b-1" });
  orders.updateOrderStatus(db, { orderId, status: "done" });
  const order = orders.getOrder(db, orderId);
  assert.deepEqual([order?.status, order?.broker_order_id, order?.approval_status], ["done", "b-1", "auto"]);
  orders.insertOrderEvent(db, { orderId, event: "submitted_to_broker", detail: { broker: "alpaca" } });
  assert.equal(db.all("SELECT * FROM order_events").length, 1);
});

test("a trade is levelled, partly closed, closed and repriced", () => {
  const db = open();
  const entryOrderId = addOrder(db);
  const tradeId = orders.insertTrade(db, { ticker: "aapl", entryOrderId, entryPrice: 100, qty: 10, stopPrice: 90 });
  assert.equal(orders.getTrade(db, tradeId)?.initial_stop, 90);
  orders.updateTradeLevels(db, { tradeId, targetPrice: 120 });
  orders.updateTradeLevels(db, { tradeId, stopPrice: 95, events: [{ e: 1 }] });
  orders.correctTradeQuantity(db, { tradeId, qty: 8, entryPrice: 101, events: [] });
  orders.addTradePartialClose(db, { tradeId, qty: 2, pnl: 5 });
  orders.addTradePartialClose(db, { tradeId, qty: 1, pnl: 3, events: [{ e: 2 }] });
  assert.deepEqual(orders.openTradeTickers(db), new Set(["AAPL"]));
  orders.closeTrade(db, { tradeId, exitReason: "reconciled_unknown", closedTs: "2026-06-02T10:00:00Z" });
  orders.setExitPrice(db, { tradeId, exitPrice: 110, realizedPnl: 70 });
  const trade = orders.getTrade(db, tradeId)!;
  assert.deepEqual(
    [trade.stop_price, trade.target_price, trade.qty, trade.closed_qty, trade.realized_pnl, trade.exit_price, trade.events_json],
    [95, 120, 8, 8, 70, 110, '[{"e":2}]'],
  );
  assert.equal(orders.openTradeTickers(db).size, 0);
});

test("a closed trade is queued for review once, and reviews are versioned", () => {
  const db = open();
  const tradeId = orders.insertTrade(db, { ticker: "AAPL", entryOrderId: addOrder(db), entryPrice: 1, qty: 1 });
  orders.closeTrade(db, { tradeId, exitPrice: 2, closedTs: "2999-01-01T00:00:00Z" });
  assert.equal(reviews.tradesToReview(db).length, 1);
  const review = { tradeId, ticker: "AAPL", nowTs: "2999-01-01T00:00:00Z" };
  assert.notEqual(reviews.queueTradeReview(db, review), null);
  assert.equal(reviews.queueTradeReview(db, review), null);
  const written = {
    tradeId, author: "luca", decisionQuality: "poor" as const, reasoning: "r", lesson: "x".repeat(300), evidence: {},
    ts: "2026-06-09T00:00:00Z",
  };
  assert.equal(reviews.insertTradeReview(db, written), 1);
  assert.equal(reviews.insertTradeReview(db, { ...written, lesson: null, reasoning: "é".repeat(301) }), 2);
  assert.equal(reviews.hasAgentReview(db, tradeId), false);
  reviews.insertTradeReview(db, { ...written, author: "ticker:AAPL" });
  assert.equal(reviews.hasAgentReview(db, tradeId), true);
  assert.equal(reviews.tradesToReview(db).length, 0);
  const latest = reviews.latestTradeReviews(db, tradeId);
  assert.deepEqual(latest.map((r) => [r.author, r.version]), [["ticker:AAPL", 1], ["luca", 2]]);
  assert.equal(reviews.lucaOpinion(latest), `Luca's opinion (2026-06-09), decision poor: "${"é".repeat(300)}…"`);
  assert.equal(reviews.lucaOpinion([]), null);
  assert.equal(reviews.closedTrades(db, { ticker: " aapl ", closedFrom: "2999-01-01" }).length, 1);
  assert.equal(reviews.closedTrades(db, { closedTo: "2998-01-01" }).length, 0);
});

test("what was known before a time excludes what came later", () => {
  const db = open();
  const write = { ticker: " aapl ", section: "notes", author: "a", value: { text: "one" } };
  assert.equal(tickers.writeDossierSection(db, { ...write, ts: "2026-01-01T00:00:00Z" }), 1);
  assert.equal(tickers.writeDossierSection(db, { ...write, ts: "2026-02-01T00:00:00Z" }), 2);
  const dossier = reviews.dossierBefore(db, "AAPL", "2026-01-15T00:00:00Z");
  assert.equal(dossier?.notes.length, 1);
  assert.equal(dossier?.notes[0].reference_date, "2026-01-01");
  const chatId = getOrCreateChat(db, "pm", "AAPL");
  appendMessage(db, { chatId, author: "pm", text: "early", cycleId: 1, ts: "2026-01-01T00:00:00Z" });
  appendMessage(db, { chatId, author: "pm", text: "late", cycleId: 1, ts: "2026-03-01T00:00:00Z" });
  assert.deepEqual(reviews.cycleMessagesBefore(db, { cycleId: 1, ts: "2026-02-01T00:00:00Z" }).map((m) => m.text), ["early"]);
});

test("a news item with a known URL is merged", () => {
  const db = open();
  const item = {
    headline: "h", summary: "s", fullText: null, url: "https://x.test/1", sourceId: null, source: "t", provider: "p",
    publishedTs: "2026-01-01T00:00:00Z", tickers: ["MSFT"], themes: ["AI"], fetchedTs: "2026-01-02T00:00:00Z",
  };
  const id = news.insertNews(db, item);
  assert.equal(news.insertNews(db, { ...item, headline: "new", summary: null, tickers: ["AAPL"] }), id);
  const [stored] = news.queryNews(db, { ticker: "aapl", theme: "ai" });
  assert.deepEqual([stored?.headline, stored?.summary, stored?.tickers], ["new", "s", ["AAPL", "MSFT"]]);
  assert.equal(news.logNewsUsage(db, { newsIds: [id, id], agent: "pm" }).length, 2);
  const before = reviews.newsBefore(db, { ticker: "AAPL", ts: "2026-01-03T00:00:00Z" });
  assert.equal(before.length, 1);
});

test("changes are published, and an agent's reply reaches the Bridge once, after the commit", () => {
  const { db, events } = withEvents();
  const relayed: number[] = [];
  db.onBridgeRelay = (id) => relayed.push(id);
  const conversationId = bridge.createBridgeConversation(db, { title: "t" });
  const chatId = getOrCreateChat(db, "pm", "AAPL");
  bridge.subscribeBridgeRelay(db, { agent: "pm", topic: "AAPL", conversationId });
  appendMessage(db, { chatId, author: "luca", text: "question" });
  assert.deepEqual(relayed, []);
  db.transaction(() => {
    appendMessage(db, { chatId, author: "pm", text: "answer" });
    assert.deepEqual(relayed, []);
  });
  appendMessage(db, { chatId, author: "pm", text: "more" });
  assert.deepEqual(relayed, [conversationId]);
  assert.deepEqual(bridge.listBridgeMessages(db, conversationId).map((m) => m.text), ["answer"]);
  const actionId = bridge.createBridgeAction(db, { conversationId, command: "halt", payload: {}, summary: "s" });
  bridge.updateBridgeAction(db, { actionId, status: "executed", resultReasons: ["ok"] });
  const action = bridge.getBridgeAction(db, actionId);
  assert.deepEqual([action?.capital, action?.payload, action?.result_reasons], [true, {}, ["ok"]]);
  logToolCall(db, { agent: "pm", tool: "macro", chatId });
  bridge.setBriefingSeen(db, "2026-01-01T00:00:00Z");
  assert.deepEqual(events.map((e) => e.type), [
    "bridge.conversation", "chat.message", "chat.message", "bridge.message", "chat.message",
    "bridge.action", "bridge.action", "tool.called", "briefing.updated",
  ]);
});

test("watchlist, flags, state, versions and inbox", () => {
  const db = open();
  tickers.addWatchlist(db, { ticker: "MSFT", note: "leader" });
  tickers.addWatchlist(db, { ticker: "MSFT", addedBy: "pm" });
  assert.deepEqual(tickers.listWatchlist(db).map((w) => [w.ticker, w.note, w.added_by]), [["MSFT", "", "pm"]]);
  assert.equal(tickers.removeWatchlist(db, "MSFT"), true);
  assert.equal(tickers.removeWatchlist(db, "MSFT"), false);
  assert.equal(tickers.getFlag(db, "k"), null);
  tickers.setFlag(db, { key: "k" });
  assert.equal(tickers.getFlag(db, "k"), "1");
  tickers.setTickerState(db, { ticker: "MSFT", state: { a: 1 } });
  assert.deepEqual(tickers.parseStateJson(tickers.getTickerState(db, "MSFT")), { a: 1 });
  assert.equal(tickers.parseStateJson(null), null);
  assert.throws(() => tickers.parseStateJson({ state_json: "{" }));
  const change = { actor: "luca", reason: "r", before: {}, after: { a: 1 } };
  assert.equal(versions.insertRiskLimitsVersion(db, change), 1);
  assert.equal(versions.insertRiskLimitsVersion(db, change), 2);
  assert.equal(versions.insertSettingsVersion(db, change), 1);
  assert.deepEqual(versions.insertPromptVersion(db, { agent: "pm", actor: "luca", reason: "r", text: "abc" }), [1, 3]);
  versions.insertPortfolioSnapshot(db, { equity: 100, cash: 50 });
  assert.equal(versions.latestPortfolioSnapshot(db)?.equity, 100);
  const itemId = versions.addInbox(db, { kind: "error", text: "Backup failed: disk" });
  assert.equal(versions.hasInboxError(db, "Backup failed"), true);
  versions.markInboxRead(db, itemId);
  assert.deepEqual(versions.listInbox(db, true), []);
  assert.ok(logLlmCall(db, { agent: "pm", model: "m", tokensIn: 1, tokensOut: 2, cost: 0.1, durationMs: 3 }) > 0);
});

test("a large database leaves one unread alert, and the WAL can be emptied", () => {
  const path = newPath();
  const db = openOfficeDb(path);
  assert.equal(versions.checkDbSizeAlert(db, 1000), false);
  assert.equal(versions.checkDbSizeAlert(db, 0), false);
  db.run("INSERT INTO blobs (hash, compressed) VALUES ('big', zeroblob(1100000))");
  assert.equal(versions.checkDbSizeAlert(db, 1), true);
  assert.equal(versions.checkDbSizeAlert(db, 1), true);
  assert.equal(versions.listInbox(db, true).filter((i) => i.text.startsWith("DB size alert")).length, 1);
  assert.equal(db.checkpointWal().busy, 0);
  assert.equal(statSync(`${path}-wal`).size, 0);
  db.close();
  assert.ok(open().sizeBytes() > 0);
});
