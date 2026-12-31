/** Tasks, chat, watchlist, dossier, reviews, annotations, inbox, alerts and news. */
import assert from "node:assert/strict";
import test from "node:test";

import { getScheduledTask, markScheduledTask, recordFailedDelivery } from "../../../src/storage/office/cycles.ts";
import { commandDesk } from "./desk.ts";

const TASK = { agent: "market_analyst", ticker: "aapl", reason: "Look" };

test("enqueue_task queues a manual task", async () => {
  const desk = commandDesk();
  const { data } = await desk.run("enqueue_task", TASK);
  assert.deepEqual(data, { task_id: 1, due: "2026-06-01T10:00:00Z" });
  const task = getScheduledTask(desk.db, 1)!;
  assert.deepEqual([task.chat, task.source, task.status], ["AAPL", "manual", "pending"]);
});

test("say writes the message and wakes only the Portfolio Manager", async () => {
  const desk = commandDesk();
  const other = await desk.run("say", { agent: "market_analyst", topic: "aapl", text: " Hi " });
  assert.equal(other.data.task_id, undefined);
  const pm = await desk.run("say", { agent: "PM", chat: "aapl", text: "Buy?" });
  assert.equal(getScheduledTask(desk.db, pm.data.task_id as number)!.chat, "AAPL");
  assert.equal(desk.count("messages"), 2);
  assert.equal(desk.count("scheduled_tasks"), 1);
});

test("change_task cancels, runs now and moves only a task still in the queue", async () => {
  const desk = commandDesk();
  /** Queues a task and returns its id. */
  const add = async () => (await desk.run("enqueue_task", TASK)).data.task_id as number;
  /** Runs change_task on one task. */
  const change = (task_id: number, action: string, when_ts?: string) =>
    desk.run("change_task", { task_id, action, when_ts });

  const cancelled = await add();
  assert.equal((await change(cancelled, "cancel")).ok, true);
  assert.match((await change(cancelled, "cancel")).reasons[0]!, /cancelled/);

  const retrying = await add();
  recordFailedDelivery(desk.db, { taskId: retrying, maxAttempts: 5, nextAttemptTs: "2026-06-09T00:00:00Z" });
  assert.equal((await change(retrying, "run_now")).ok, true);
  assert.equal(getScheduledTask(desk.db, retrying)!.next_attempt_ts, null);

  assert.equal((await change(retrying, "move", "2026-06-24T10:00:00+01:00")).ok, true);
  assert.equal(getScheduledTask(desk.db, retrying)!.when_ts, "2026-06-24T09:00:00Z");
  assert.deepEqual((await change(retrying, "move", "2026-05-01T10:00:00Z")).reasons, ["The new time is already past."]);

  for (const status of ["delivered", "merged", "failed"] as const) {
    const task = await add();
    markScheduledTask(desk.db, { taskId: task, status });
    assert.equal((await change(task, "cancel")).ok, false);
    assert.equal((await change(task, "run_now")).ok, false);
    assert.equal(getScheduledTask(desk.db, task)!.status, status);
  }

  assert.deepEqual((await change(999, "cancel")).reasons, ["Task 999 does not exist."]);
  const review = await add();
  desk.db.run("UPDATE scheduled_tasks SET source = 'trade_review' WHERE id = ?", review);
  assert.match((await change(review, "cancel")).reasons[0]!, /cannot be cancelled/);
});

test("the watchlist is added to and removed from, but not while a position is held", async () => {
  const desk = commandDesk();
  assert.deepEqual((await desk.run("add_watchlist", { ticker: "msft" })).data, { ticker: "MSFT" });
  assert.equal((await desk.run("remove_watchlist", { ticker: "MSFT" })).ok, true);
  await desk.buy();
  const held = await desk.run("remove_watchlist", { ticker: "AAPL" });
  assert.deepEqual([held.ok, held.data], [false, { ticker: "AAPL" }]);
  assert.match(held.reasons[0]!, /open position/);
});

test("add_dossier_note signs the note and versions the dossier", async () => {
  const desk = commandDesk();
  const { data } = await desk.run("add_dossier_note", { ticker: "aapl", text: " Watch margins " }, "luca");
  assert.equal(data.ticker, "AAPL");
  assert.equal(data.version, 1);
  const note = data.note as Record<string, unknown>;
  assert.deepEqual([note.author, note.text, note.ts], ["luca", "Watch margins", "2026-06-01T10:00:00Z"]);
  assert.deepEqual((await desk.run("add_dossier_note", { ticker: "AAPL", text: "  " })).reasons, ["Note text is required"]);
});

test("review_trade is signed by Luca, versioned, and only for a closed trade", async () => {
  const desk = commandDesk();
  await desk.buy();
  const review = { trade_id: 1, decision_quality: "good", reasoning: "Why" };
  assert.match((await desk.run("review_trade", review)).reasons[0]!, /still open/);
  desk.db.run("UPDATE trades SET closed_ts = '2026-06-01T10:00:00Z', exit_price = 160 WHERE id = 1");
  assert.match((await desk.run("review_trade", review, "cli")).reasons[0]!, /only the cockpit/);
  assert.deepEqual((await desk.run("review_trade", review)).data, { trade_id: 1, version: 1 });
  const second = await desk.run("review_trade", { ...review, decision_quality: "poor", lesson: " Halve " });
  assert.equal(second.data.version, 2);
});

test("annotations are created, updated only when they change, then struck for good", async () => {
  const desk = commandDesk();
  const drawing = { type: "line", points: [{ time: 1, price: 2 }], color: "red" };
  const line = { id: "a1", ticker: "aapl", drawing };
  await desk.run("upsert_annotation", line);
  const { type, points, color } = drawing;
  await desk.run("upsert_annotation", { ...line, drawing: { color, points, type } });
  await desk.run("upsert_annotation", { ...line, timeframe: "1d" });
  const written = desk.types().filter((type) => type.startsWith("annotation."));
  assert.deepEqual(written, ["annotation.created", "annotation.updated"]);
  assert.equal((await desk.run("strike_annotation", { id: "a1" })).ok, true);
  assert.deepEqual((await desk.run("upsert_annotation", line)).reasons, ["Annotation is struck"]);
  assert.deepEqual((await desk.run("strike_annotation", { id: "no" })).reasons, ["Annotation not found"]);
});

test("refresh_data answers at once and reports when the data is in", async () => {
  const desk = commandDesk();
  const result = await desk.run("refresh_data", { kinds: ["prices"] });
  assert.deepEqual(result.data, { status: "accepted", kinds: ["prices"] });
  await new Promise((resolve) => setImmediate(resolve));
  const event = desk.events.since(0).find((one) => one.type === "data.refreshed")!;
  assert.deepEqual(event.payload, { kinds: ["prices"], force: false, count: 1 });
});

test("mark_inbox_read and ingest_alert", async () => {
  const desk = commandDesk();
  desk.db.run("INSERT INTO inbox (ts, kind, text, read) VALUES ('2026-06-01T09:00:00Z', 'x', 'y', 0)");
  assert.equal((await desk.run("mark_inbox_read", { item_id: 1 })).ok, true);
  assert.equal(desk.db.get("SELECT read FROM inbox WHERE id = 1")!.read, 1);
  const alert = await desk.run("ingest_alert", { ticker: "aapl", source: "price_alert", reason: "Fell" });
  assert.equal(getScheduledTask(desk.db, alert.data.task_id as number)!.chat, "AAPL");
});

test("news: sources are managed, an item is forwarded to an agent, a refresh runs", async () => {
  const desk = commandDesk();
  const added = await desk.run("add_news_source", { name: "Feed", url: "https://example.test/rss" });
  const source_id = added.data.source_id as number;
  assert.equal((await desk.run("set_news_source_enabled", { source_id, enabled: false })).ok, true);
  assert.deepEqual((await desk.run("refresh_news", { source_id: null })).data, { refreshed: true });
  assert.ok(desk.calls.includes("refreshNews"));
  assert.equal((await desk.run("remove_news_source", { source_id })).ok, true);
  assert.deepEqual((await desk.run("remove_news_source", { source_id })).reasons, ["Source not found"]);

  desk.db.run(
    "INSERT INTO news (source, headline, published_at, fetched_at) " +
      "VALUES ('Wire', 'Chips up', '2026-06-01T09:00:00Z', '2026-06-01T09:00:00Z')",
  );
  const forwarded = await desk.run("forward_news", { news_id: 1, to: { agent: "sentiment_analyst" }, note: "See" });
  const message = desk.db.get("SELECT text FROM messages WHERE id = ?", forwarded.data.message_id as number)!;
  assert.equal(message.text, "[Forwarded by the user] **Chips up**\nSource: Wire | N/A\nNote: See");
  const toTicker = await desk.run("forward_news", { news_id: 1, to: { ticker: "aapl" } });
  assert.equal(desk.db.get("SELECT agent FROM chats WHERE id = ?", toTicker.data.chat_id as number)!.agent, "portfolio_manager");
  assert.deepEqual((await desk.run("forward_news", { news_id: 9, to: {} })).reasons, ["News item not found"]);
  assert.deepEqual((await desk.run("forward_news", { news_id: 1, to: {} })).reasons, ["Invalid 'to' destination spec"]);
});
