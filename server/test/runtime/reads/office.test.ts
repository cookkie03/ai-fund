import assert from "node:assert/strict";
import { test } from "node:test";
import { analysisMap } from "../../../src/runtime/reads/analysis-map.ts";
import { bridgeActions, bridgeConversation, bridgeConversations } from "../../../src/runtime/reads/bridge.ts";
import { briefing } from "../../../src/runtime/reads/briefing.ts";
import { calendarEvents, newsItem, newsItems, newsSources } from "../../../src/runtime/reads/news.ts";
import { agents, chat, chatTopics, cycle, inbox, toolCalls, usage } from "../../../src/runtime/reads/office.ts";
import { timeline } from "../../../src/runtime/reads/timeline.ts";
import { closedTrades, tradeReviews } from "../../../src/runtime/reads/trade-reviews.ts";
import {
  annotations, dossier, dossiers, proposals, tickerState, watchlistActivity,
} from "../../../src/runtime/reads/tickers.ts";
import { insert, openTrade, snapshot, testRuntime } from "./fixtures.ts";

const TS = "2026-06-10T12:00:00Z";

test("agents, chats, cycles, tool calls and usage", () => {
  const runtime = testRuntime();
  const { db } = runtime;
  insert(db, "agents", { name: "ticker:AAPL", role: "ticker_agent", status: "working" });
  insert(db, "agents", { name: "bridge", role: "bridge", status: "idle" });
  insert(db, "llm_calls", { ts: TS, agent: "bridge", model: "m", tokens_in: 3, tokens_out: 4, cost: 0.5 });
  const cycleId = insert(db, "cycles", { ticker: "AAPL", status: "open", opened_ts: TS });
  const chatId = insert(db, "chats", { agent: "bridge", topic: "AAPL", created_at: TS });
  for (const [author, text] of [["ticker:AAPL", "first"], ["system", "Auto-deferred: no price"]]) {
    insert(db, "messages", { chat_id: chatId, author: author!, ts: TS, text: text!, kind: "original", cycle_id: cycleId });
  }
  insert(db, "tool_calls", {
    ts: TS, agent: "bridge", chat_id: chatId, tool: "ohlcv", params_json: "{}", result_json: "[1]", cycle_id: cycleId,
  });

  const listed = agents(runtime);
  const bridge = listed.find((agent) => agent.name === "bridge")!;
  assert.deepEqual([bridge.today_tokens, bridge.today_cost, bridge.status], [7, 0.5, "idle"]);
  const desk = listed.find((agent) => agent.name === "ticker:AAPL")!;
  assert.deepEqual([desk.kind, desk.ticker, desk.supervisor, desk.status], ["ticker", "AAPL", "portfolio_manager", "working"]);
  assert.equal(chatTopics(runtime, { agent: "bridge" })[0]!.message_count, 2);
  assert.deepEqual(chat(runtime, { agent: "bridge", topic: "AAPL", limit: 1 }).map((row) => row.author), ["system"]);
  assert.deepEqual(chat(runtime, { agent: "bridge", topic: "none" }), []);
  assert.equal(cycle(runtime, { id: cycleId })!.messages.length, 2);
  assert.deepEqual(toolCalls(runtime).map((call) => [call.tool, call.result, call.success, call.topic]),
    [["ohlcv", [1], true, "AAPL"]]);
  assert.equal(usage(runtime, { from: "2026-06-10T13:00:00+02:00" })[0]!.calls, 1);
  assert.deepEqual(usage(runtime, { to: TS }), []);
  const map = analysisMap(runtime, { id: cycleId })!;
  assert.deepEqual(map.links, [{ from: "ticker:AAPL", to: "bridge", messages: 1 }]);
  assert.equal(map.stopped_because, "Auto-deferred: no price");
  assert.equal(analysisMap(runtime, { id: 99 }), null);
});

test("dossiers age, proposals hide the processing state and state can be absent", () => {
  const runtime = testRuntime();
  const { db } = runtime;
  snapshot(db);
  const document = {
    version: 1, updated_ts: TS, updated_by: "a", thesis: { direction: "long" },
    desks: [
      { section: "technical", status: "active", reference_date: "2026-06-09T00:00:00Z" },
      { section: "news", status: "active", reference_date: "2026-01-01T00:00:00Z" },
      { section: "other", status: "active" },
    ],
  };
  insert(db, "dossier_versions", {
    ticker: "AAPL", version: 1, ts: TS, author: "a", sections_json: "[]", document_json: JSON.stringify(document),
  });
  insert(db, "proposals", {
    ticker: "AAPL", agent: "a", status: "processing", direction: "long", conviction: 0.5, submitted_ts: TS, reason: "r",
  });
  insert(db, "chart_annotations", {
    id: "n1", ticker: "AAPL", drawing_json: '{"type":"line"}', author: "a", created_at: TS, updated_at: TS,
    status: "struck",
  });
  insert(db, "events", {
    ts: TS, type: "watchlist.removed", actor: "a", subject: "watchlist:AAPL", payload: '{"note":"done"}',
  });

  const found = dossier(runtime, { ticker: "aapl" })!;
  assert.deepEqual(found.desks.map((desk) => desk.status), ["active", "stale", "stale"]);
  assert.deepEqual([found.portfolio.invested, found.identity.current_price], [true, 120]);
  assert.equal(dossier(runtime, { ticker: "ZZZ" }), null);
  assert.deepEqual(dossiers(runtime).map((row) => [row.ticker, row.stale_count]), [["AAPL", 2]]);
  assert.equal(proposals(runtime)[0]!.status, "accepted");
  assert.equal(tickerState(runtime, { ticker: "AAPL" }), null);
  assert.deepEqual(annotations(runtime, { ticker: "aapl" }), []);
  assert.equal(annotations(runtime, { ticker: "aapl", include_struck: true })[0]!.drawing.type, "line");
  const [removed] = watchlistActivity(runtime);
  assert.deepEqual([removed!.action, removed!.ticker, removed!.reason], ["remove", "AAPL", "done"]);
});

test("news is paged and marked with what is held and watched", () => {
  const runtime = testRuntime();
  const { db } = runtime;
  snapshot(db);
  const source = insert(db, "news_sources", { provider: "rss", name: "Feed" });
  for (const [ts, ticker] of [["2026-06-10T10:00:00Z", "AAPL"], ["2026-06-01T10:00:00Z", "MSFT"]]) {
    insert(db, "news", {
      headline: `About ${ticker}`, published_at: ts!, published_ts: ts!, fetched_ts: ts!, fetched_at: ts!,
      source: "Feed", source_id: source, tickers_json: JSON.stringify([ticker]), themes_json: '["Tech"]',
    });
  }
  insert(db, "news_usage", { news_id: 1, agent: "a", kind: "read", ts: TS });

  const page = newsItems(runtime, { limit: 1 });
  assert.deepEqual([page.items[0]!.in_portfolio, page.items[0]!.usage.reads, page.next_before],
    [true, 1, "2026-06-10T10:00:00Z"]);
  assert.deepEqual(newsItems(runtime, { scope: "watchlist" }).items, []);
  assert.equal(newsItems(runtime, { theme: "tech" }).items.length, 2);
  assert.equal(newsItem(runtime, { id: 1 })!.usage_detail.length, 1);
  assert.equal(newsSources(runtime)[0]!.items_24h, 1);
});

test("timeline: the past, what has a time and what waits for a condition", () => {
  const runtime = testRuntime({
    status: () => ({
      brokerConfigured: true, streamConnected: true, streamError: null,
      nextRuns: { expire_pending: "2026-06-10T20:00:00+00:00" },
    }),
  });
  const { db } = runtime;
  openTrade(db);
  db.run("UPDATE orders SET approval_status = 'pending'");
  insert(db, "events", { ts: TS, type: "cycle.closed", actor: "a", payload: '{"ticker":"aapl","outcome":"hold"}' });
  insert(db, "scheduled_tasks", {
    agent: "a", chat: "AAPL", when_ts: "2026-06-11T00:00:00Z", source: "s", reason: "r", status: "pending",
  });
  insert(db, "calendar_events", {
    kind: "macro", ts: "2026-06-12T00:00:00Z", title: "CPI", source: "x", fetched_at: TS, importance: "high",
  });

  const all = timeline(runtime);
  assert.deepEqual(all.past.map((row) => [row.ticker, row.status]), [["AAPL", "hold"]]);
  assert.deepEqual(all.planned.map((row) => row.ts),
    ["2026-06-10T20:00:00Z", "2026-06-11T00:00:00Z", "2026-06-12T00:00:00Z"]);
  assert.deepEqual(all.armed.map((rule) => rule.kind), ["price", "earnings", "calendar", "market"]);
  assert.deepEqual(timeline(runtime, { ticker: "aapl" }).armed.map((rule) => rule.kind), ["price", "earnings"]);
  assert.deepEqual(timeline(runtime, { agent: "a" }).armed, []);
  assert.equal(calendarEvents(runtime, { kind: "earnings" }).length, 0);
});

test("briefing, inbox, closed trades and their reviews", () => {
  const runtime = testRuntime();
  const { db } = runtime;
  const trade = openTrade(db, {
    closed_ts: "2026-06-10T13:00:00Z", exit_price: 110, realized_pnl: 100, closed_qty: 10, exit_reason: "tp",
  });
  insert(db, "inbox", { ts: TS, kind: "alert", text: "price moved" });
  insert(db, "events", { ts: TS, type: "halt.changed", actor: "a", payload: '{"status":"halted","reason":"drawdown"}' });

  const found = briefing(runtime);
  assert.deepEqual(found.items.map((item) => item.title), [
    "Trade AAPL closed (10.0 @ 100.0) P&L: 100.0", "Alert: price moved", "Trading Halt activated",
  ]);
  assert.deepEqual([found.summary_text, found.portfolio, found.counts.alerts], [null, null, 1]);
  assert.equal(inbox(runtime, { unread_only: true }).length, 1);
  assert.equal(closedTrades(runtime, { result: "win" }).found, 1);
  assert.equal(closedTrades(runtime, { result: "loss" }).found, 0);
  assert.deepEqual(tradeReviews(runtime, { trade_id: trade })!.reviews, []);
  assert.equal(tradeReviews(runtime, { trade_id: 99 }), null);
});

test("bridge conversations hide the archived ones and decode their actions", () => {
  const runtime = testRuntime();
  const { db } = runtime;
  const id = insert(db, "bridge_conversations", { title: "Risk", created_ts: TS, updated_ts: TS });
  insert(db, "bridge_conversations", { title: "Old", created_ts: TS, updated_ts: TS, archived: 1 });
  const action = insert(db, "bridge_actions", {
    conversation_id: id, command: "halt", payload_json: "{}", summary: "Halt", created_ts: TS,
  });
  insert(db, "bridge_messages", {
    conversation_id: id, author: "bridge", kind: "text", text: "halting?", ts: TS, action_id: action,
  });

  assert.deepEqual(bridgeConversations(runtime).map((row) => [row.title, row.message_count]), [["Risk", 1]]);
  assert.equal(bridgeConversations(runtime, { archived: null }).length, 2);
  assert.equal(bridgeConversations(runtime, { q: "halting", archived: null }).length, 1);
  const [message] = bridgeConversation(runtime, { id })!.messages;
  assert.deepEqual([message!.action!.payload, message!.action!.capital, "action_id" in message!], [{}, true, false]);
  assert.equal(bridgeActions(runtime, { status: "pending, done" }).length, 1);
  assert.equal(bridgeConversation(runtime, { id: 99 }), null);
});
