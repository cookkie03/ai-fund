/** Trade lifecycle: entry, trailing stop, exits, state restored after a restart. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { dec } from "../../src/decimal.ts";
import { trailStop } from "../../src/execution/order-flow.ts";
import { onPrice, recordExitFill, recordPartialExit } from "../../src/execution/trade-exits.ts";
import { createTradeManager, getOpenTrade, recordEntryFill } from "../../src/execution/trade-manager.ts";
import type { DraftText } from "../../src/execution/order-draft.ts";
import { breakMethod, createDesk, draftOf } from "./desk.ts";

/** A trade opened by the fill of a sent order: entry 50, ATR 3, stop 44 unless told otherwise. */
async function openTrade(draft: Partial<DraftText> = {}, fill = "50") {
  const desk = createDesk();
  const sent = await desk.send(draftOf({ symbol: "MSFT", entry: "50", stop: "44", take_profit: "65", atr: "3", ...draft }));
  desk.broker.fillOrder(sent.broker_order_id!, fill);
  const tradeId = recordEntryFill(desk.flow.trades, { orderId: sent.order_id!, fillPrice: fill, qty: 10 });
  /** The latest trade of the desk. */
  const trade = () => desk.lastTrade();
  /** Tries to move the trailing stop to this price. */
  const price = (value: number | string) => trailStop(desk.flow, "MSFT", value);
  /** The stop prices sent to the broker. */
  const stops = () => desk.broker.modified_stops.map(([, stop]) => stop.toNumber());
  return { desk, sent, tradeId, trade, price, stops, manager: desk.flow.trades };
}

test("an entry fill records the trade, its events and its trailing state", async () => {
  const { desk, sent, trade, manager } = await openTrade({}, "48.5");

  assert.deepEqual([trade().ticker, trade().entry_price, trade().qty, trade().closed_ts], ["MSFT", 48.5, 10, null]);
  assert.deepEqual([trade().stop_price, trade().target_price, trade().initial_stop], [44, 65, 44]);
  const [entry] = JSON.parse(trade().events_json!);
  assert.deepEqual([entry.event, entry.price, entry.stop_source, entry.atr_source], ["entry_filled", 48.5, "draft", "draft"]);
  assert.equal(desk.status(sent), "filled");
  assert.ok(desk.eventNames(sent.order_id!).includes("filled"));
  assert.match(desk.inbox("order_executed")[0]!, /MSFT/);
  const state = manager.trailingStates.get("MSFT")!;
  assert.deepEqual([String(state.entry), String(state.atr), String(state.stop), state.active], ["48.5", "3", "44", false]);
  const types = desk.published().map((event) => event.type);
  for (const type of ["trade.opened", "position.changed", "portfolio.updated"]) assert.ok(types.includes(type), type);
});

test("the stop moves once the trail activates and never goes down", async () => {
  const { desk, trade, price, stops } = await openTrade();

  assert.equal((await price(53))!.stopChanged, false);
  assert.deepEqual(stops(), []);
  assert.equal((await price(55))!.state.stop.toNumber(), 52);
  assert.equal((await price("53.5"))!.stopChanged, false);
  assert.equal((await price(58))!.state.stop.toNumber(), 55);

  assert.deepEqual(stops(), [52, 55]);
  assert.equal(trade().stop_price, 55);
  assert.match(trade().events_json!, /trailing_stop_updated/);
  assert.ok(desk.eventNames(trade().entry_order_id).includes("modify_stop"));
});

test("a restart restores the trailing state", async () => {
  const { desk, price } = await openTrade();
  await price(58);

  const restored = createTradeManager(desk.db, desk.broker, () => new Date());

  const state = restored.trailingStates.get("MSFT")!;
  assert.deepEqual([String(state.entry), state.active, String(state.stop)], ["50", true, "55"]);
  assert.equal((await onPrice(restored, "MSFT", 61))!.state.stop.toNumber(), 58);
});

test("no trailing on an unknown ticker or on placeholder levels", async () => {
  const { desk, price, stops } = await openTrade({ atr: null });
  assert.equal(await price(80), null);
  assert.deepEqual(stops(), []);
  assert.equal(createTradeManager(desk.db, desk.broker, () => new Date()).untrailed.has("MSFT"), true);
  assert.equal(await trailStop(desk.flow, "UNKNOWN", 100), null);
});

test("an unreadable draft flags the placeholder stop and reports it", async () => {
  const desk = createDesk();
  const sent = await desk.send(draftOf({ symbol: "MSFT", entry: "50", stop: "44", take_profit: "65" }));
  desk.db.run("UPDATE orders SET draft_json = '{broken' WHERE id = ?", sent.order_id);

  recordEntryFill(desk.flow.trades, { orderId: sent.order_id!, fillPrice: "48.5", qty: 10 });

  assert.equal(JSON.parse(desk.lastTrade().events_json!)[0].stop_source, "fallback");
  assert.equal(desk.lastTrade().stop_price, 46.5);
  assert.match(desk.inbox("trade_levels_unknown")[0]!, /MSFT/);
});

for (const reason of ["tp", "sl", "pm_sell", "expired"] as const) {
  test(`an exit (${reason}) closes the trade and drops its state`, async () => {
    const { desk, tradeId, trade, manager, price } = await openTrade();

    recordExitFill(manager, { tradeId, exitPrice: 60, exitReason: reason, ts: "2026-11-18T15:30:00Z" });

    assert.deepEqual([trade().closed_ts, trade().exit_price, trade().exit_reason], ["2026-11-18T15:30:00Z", 60, reason]);
    assert.equal(trade().realized_pnl, 100);
    assert.match(trade().events_json!, new RegExp(`exit_${reason}`));
    assert.equal(manager.trailingStates.has("MSFT"), false);
    assert.equal(getOpenTrade(desk.db, "MSFT"), null);
    assert.equal(await price(70), null);
    assert.ok(desk.published().some((event) => event.type === "task.enqueued" && event.payload.source === "trade_review"));
  });
}

test("a partial exit keeps the trade open and refuses more than is left", async () => {
  const { tradeId, trade, manager } = await openTrade();
  recordPartialExit(manager, tradeId, 4, 60);
  assert.deepEqual([trade().closed_qty, trade().realized_pnl, trade().closed_ts], [4, 40, null]);
  assert.throws(() => recordPartialExit(manager, tradeId, 7, 60), /remaining 6\.0/);
});

test("a failed stop move changes nothing and is retried", async () => {
  const { desk, trade, price, stops, manager } = await openTrade();
  const restore = breakMethod(desk.broker, "moveStop", "broker unreachable");

  assert.equal(await price(58), null);
  assert.equal(trade().stop_price, 44);
  assert.equal(String(manager.trailingStates.get("MSFT")!.stop), "44");
  assert.ok(desk.eventNames(trade().entry_order_id).includes("modify_stop_failed"));

  restore();
  await price(58);
  assert.deepEqual([stops(), trade().stop_price], [[55], 55]);
});

test("a stop that keeps failing is reported once until it works again", async () => {
  const { desk, price, trade } = await openTrade();
  /** The number of failed stop changes. */
  const failures = () => desk.eventNames(trade().entry_order_id).filter((name) => name === "modify_stop_failed").length;
  /** The inbox messages about a stop that did not move. */
  const messages = () => desk.inbox("stop_not_moved");
  let restore = breakMethod(desk.broker, "moveStop");

  await price(58);
  assert.deepEqual([failures(), messages().length], [1, 0]); // one failure is only a delay
  await price(58);
  await price(58);
  assert.deepEqual([failures(), messages().length], [1, 1]);
  assert.match(messages()[0]!, /MSFT should rise to 55\.00.*stays at 44\.0/);
  await price(59);
  assert.deepEqual([failures(), messages().length], [2, 1]);

  restore();
  await price(59);
  restore = breakMethod(desk.broker, "moveStop");
  await price(60);
  await price(60);
  assert.deepEqual([failures(), messages().length], [3, 2]);
});

test("a real ATR and fill price give a stop in cents, moved once per cent", async () => {
  const { price, stops, trade } = await openTrade({ atr: "1.23742" }, "49.98765");
  await price("51.8791");
  await price("51.8802");
  await price("51.8899");
  assert.deepEqual(stops(), [50.64, 50.65]);
  assert.equal(trade().stop_price, 50.65);
});

test("the proposer is the buy suggestion with the highest conviction", async () => {
  const desk = createDesk();
  desk.db.run(
    "INSERT INTO ticker_state (ticker, state_json, updated_ts) VALUES (?, ?, ?)", "AAPL",
    JSON.stringify({ suggestions: { a: { direction: "buy", conviction: 0.2 }, b: { direction: "BUY", conviction: 0.9 } } }),
    "2026-06-01T00:00:00Z",
  );
  await desk.buy();
  assert.equal(desk.lastTrade().proposed_by, "b");
});

test("exit fill of an unknown trade throws", async () => {
  const desk = createDesk();
  assert.throws(() => recordExitFill(desk.flow.trades, { tradeId: 9, exitPrice: dec(1), exitReason: "tp" }), /not found/);
});
