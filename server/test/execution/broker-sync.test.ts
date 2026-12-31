/** The stream and the sync: fills, exits, positions gone, stops and targets as the broker has them. */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Sale, TradeUpdate } from "../../src/brokers/types.ts";
import { dec } from "../../src/decimal.ts";
import { applyUpdate, cancelBuysAtCheck, haltTrading, syncWithBroker } from "../../src/execution/order-flow.ts";
import { closingSale } from "../../src/execution/position-stops.ts";
import { enqueueScheduledTask } from "../../src/storage/office/cycles.ts";
import { insertOrder, updateOrderStatus } from "../../src/storage/office/orders.ts";
import { breakMethod, createDesk, position } from "./desk.ts";

type Desk = ReturnType<typeof createDesk>;

/** A test broker trade update. */
function update(event: string, id: string, side: string, price: number, more: Partial<TradeUpdate> = {}): TradeUpdate {
  return {
    event, price: dec(price), qty: dec(10), timestamp: `2026-06-01T10:${event === "fill" && side === "sell" ? "30" : "05"}:00Z`,
    order: { id, symbol: "AAPL", side, order_type: side === "buy" ? "limit" : "stop", status: event === "fill" ? "filled" : event },
    ...more,
  };
}

test("an entry fill from the stream opens the trade, once", async () => {
  const desk = createDesk();
  const sent = await desk.send();
  const fill = update("fill", sent.broker_order_id!, "buy", 150);

  await applyUpdate(desk.flow, fill);
  const published = desk.published().length;
  await applyUpdate(desk.flow, fill);

  assert.equal(desk.status(sent), "filled");
  assert.equal(desk.db.all("SELECT * FROM trades").length, 1);
  assert.equal(desk.lastTrade().entry_price, 150);
  assert.equal(desk.published().length, published);
  const changed = desk.published().find((event) => event.type === "order.status_changed")!;
  assert.deepEqual([changed.actor, changed.payload.status, changed.payload.price], ["broker_stream", "filled", 150]);
  assert.ok(desk.published().some((event) => event.type === "trade.opened"));
});

for (const [reason, price] of [["tp", 170], ["sl", 140]] as const) {
  test(`an exit fill from the stream closes the trade as ${reason}`, async () => {
    const desk = createDesk();
    const sent = await desk.send();
    await applyUpdate(desk.flow, update("fill", sent.broker_order_id!, "buy", 150));

    await applyUpdate(desk.flow, update("fill", "leg-9", "sell", price, { exit_reason: reason }));

    const trade = desk.lastTrade();
    assert.deepEqual([trade.exit_reason, trade.exit_price, trade.closed_ts], [reason, price, "2026-06-01T10:30:00Z"]);
    assert.ok(desk.published().some((e) => e.type === "trade.closed" && e.payload.exit_reason === reason));
  });
}

test("cancel and accepted events; a late one does not reopen a finished order", async () => {
  const desk = createDesk();
  const sent = await desk.send();
  await applyUpdate(desk.flow, update("accepted", sent.broker_order_id!, "buy", 150));
  assert.equal(desk.status(sent), "submitted");
  assert.ok(desk.eventNames(sent.order_id!).includes("accepted"));

  await applyUpdate(desk.flow, update("canceled", sent.broker_order_id!, "buy", 150));
  assert.equal(desk.status(sent), "cancelled");

  for (const final of ["filled", "cancelled", "superseded", "expired"]) {
    updateOrderStatus(desk.db, { orderId: sent.order_id!, status: final });
    await applyUpdate(desk.flow, update("new", sent.broker_order_id!, "buy", 150, { timestamp: `late-${final}` }));
    assert.equal(desk.status(sent), final);
  }
});

test("a fill missed offline opens the trade at the sync, which is idempotent", async () => {
  const desk = createDesk();
  const sent = await desk.send();
  desk.broker.fillOrder(sent.broker_order_id!);

  assert.deepEqual(await syncWithBroker(desk.flow), [sent.order_id]);
  assert.equal(desk.status(sent), "filled");
  assert.equal(desk.lastTrade().closed_ts, null);
  const published = desk.published().length;
  assert.deepEqual(await syncWithBroker(desk.flow), []);
  assert.equal(desk.published().length, published);
});

test("unreadable positions never close a trade", async () => {
  const desk = createDesk();
  await desk.buy();
  breakMethod(desk.broker, "getPositions");
  await desk.check();
  assert.equal(desk.lastTrade().closed_ts, null);
});

test("a position gone takes price and reason from the filled leg of its bracket", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const bracket = desk.broker.orders.get(bought.broker_order_id!)!;
  bracket.legs = [{
    ...bracket, id: "leg", status: "filled", order_type: "limit", average_fill_price: dec(175),
    filled_at: "2026-11-20T12:00:00Z", legs: [],
  }];
  desk.broker.positions = [];

  await desk.check();

  const trade = desk.lastTrade();
  assert.deepEqual([trade.exit_reason, trade.exit_price, trade.closed_ts], ["tp", 175, "2026-11-20T12:00:00Z"]);
  assert.equal(desk.inbox("position_without_stop").length, 0);
});

/** A test sale. */
const sale = (shares: number, price: number, at: Date, kind: Sale["kind"] = "other"): Sale =>
  ({ quantity: dec(shares), price: dec(price), filled_at: at.toISOString(), kind });
const T0 = new Date("2026-12-01T15:00:00Z");
/** The time this many hours after the start. */
const hour = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);

test("the sales must cover every share, between the opening and the closing", () => {
  /** The price of the closing sale, or null. */
  const price = (sales: ReturnType<typeof sale>[]) =>
    closingSale(sales, dec(10), T0, hour(5))?.price.toNumber() ?? null;
  assert.equal(price([sale(10, 12, hour(1))]), 12);
  assert.equal(price([sale(4, 20, hour(1)), sale(6, 10, hour(2))]), 14);
  assert.equal(price([sale(50, 99, hour(-1)), sale(10, 12, hour(1))]), 12);
  assert.equal(price([sale(9, 12, hour(1))]), null);
  assert.equal(price([sale(10, 12, hour(9))]), null);
  assert.equal(price([]), null);
});

/** A sale made just after now. */
const soldNow = (price: number, kind: Sale["kind"] = "other") => sale(10, price, new Date(Date.now() + 1000), kind);

for (const [kind, reason] of [["other", "reconciled_unknown"], ["stop", "sl"], ["target", "tp"]] as const) {
  test(`a position sold by hand (${kind}) keeps price and result`, async () => {
    const desk = createDesk();
    await desk.buy();
    desk.broker.hand_sold.set("AAPL", [soldNow(160, kind)]);
    desk.broker.positions = [];

    await desk.check();

    const trade = desk.lastTrade();
    assert.deepEqual([trade.exit_price, trade.exit_reason, trade.realized_pnl], [160, reason, 100]);
  });
}

test("unreadable sales leave the trade open until they can be read", async () => {
  const desk = createDesk();
  await desk.buy();
  desk.broker.positions = [];
  const restore = breakMethod(desk.broker, "finishedSells");
  await desk.check();
  assert.equal(desk.lastTrade().closed_ts, null);

  restore();
  desk.broker.hand_sold.set("AAPL", [soldNow(160)]);
  await desk.check();
  assert.equal(desk.lastTrade().exit_price, 160);
});

test("a trade closed without its price is reported, and gets the price once", async () => {
  const desk = createDesk();
  await desk.buy();
  desk.broker.positions = [];
  await desk.check();
  assert.deepEqual([desk.lastTrade().exit_price, desk.lastTrade().exit_reason], [null, "reconciled_unknown"]);
  assert.match(desk.inbox("order_executed").at(-1)!, /reconciliation/);

  desk.db.run("UPDATE trades SET closed_ts = ?", new Date(Date.now() + 300_000).toISOString());
  desk.broker.hand_sold.set("AAPL", [soldNow(160)]);
  desk.flow.exitsChecked.clear(); // as after a restart
  await desk.check();
  await desk.check();

  assert.equal(desk.lastTrade().exit_price, 160);
  assert.equal(desk.inbox("trade_exit_price_found").length, 1);
});

/** Buys and then removes the stop at the broker. */
async function boughtWithoutStop(desk: Desk) {
  const bought = await desk.buy();
  desk.broker.orders.get(bought.broker_order_id!)!.stop_loss = null; // the bracket's stop expired
  return bought;
}
/** The inbox warnings about a position without a stop. */
const warnings = (desk: Desk) => desk.inbox("position_without_stop");
/** The live stop (and target) orders that cover this many shares. */
const exitsOf = (shares: number, stop: number, target: number | null = null) =>
  ({ stop_quantity: dec(shares), stop: dec(stop), target: target === null ? null : dec(target) });

test("a stop placed by hand protects the trade and gives it its levels", async () => {
  const desk = createDesk();
  await boughtWithoutStop(desk);
  desk.broker.hand_placed.set("AAPL", exitsOf(10, 135, 180));

  await desk.check();
  await desk.check();

  const trade = desk.lastTrade();
  assert.deepEqual(warnings(desk), []);
  assert.deepEqual([trade.stop_price, trade.target_price], [135, 180]);
  assert.equal(trade.events_json!.split("exits_found_at_broker").length - 1, 1);
});

test("a stop placed by hand on some shares leaves the others reported", async () => {
  const desk = createDesk();
  await boughtWithoutStop(desk);
  desk.broker.hand_placed.set("AAPL", exitsOf(4, 135));
  await desk.check();
  assert.match(warnings(desk)[0]!, /6 shares of AAPL/);
  assert.equal(desk.lastTrade().stop_price, 140);
});

test("the stop of the bracket is not counted twice", async () => {
  const desk = createDesk();
  await desk.buy();
  desk.broker.hand_placed.set("AAPL", exitsOf(10, 135));
  await desk.check();
  assert.equal(desk.lastTrade().stop_price, 140);
});

test("unreadable exits or stops are not a missing stop", async () => {
  const desk = createDesk();
  await boughtWithoutStop(desk);
  const restore = breakMethod(desk.broker, "liveExits");
  await desk.check();
  assert.deepEqual([warnings(desk), desk.flow.liveExits.size], [[], 0]);
  restore();
  breakMethod(desk.broker, "liveStopQuantity");
  await desk.check();
  assert.deepEqual(warnings(desk), []);
  delete (desk.broker as any).liveStopQuantity;
  breakMethod(desk.broker, "getPositions");
  await desk.check();
  assert.deepEqual(warnings(desk), []);
});

test("a trade with only the last piece of its buy is corrected once", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  Object.assign(desk.broker.orders.get(bought.broker_order_id!)!, {
    filled_quantity: dec(78), average_fill_price: dec("149.5"),
  });
  desk.flow.quantitiesChecked.clear();

  await desk.check();
  await desk.check();

  assert.deepEqual([desk.lastTrade().qty, desk.lastTrade().entry_price], [78, 149.5]);
  assert.equal(desk.inbox("trade_quantity_corrected").length, 1);
});

test("a trade partly sold keeps its quantity", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  desk.db.run("UPDATE trades SET closed_qty = 3");
  desk.broker.orders.get(bought.broker_order_id!)!.filled_quantity = dec(78);
  desk.flow.quantitiesChecked.clear();
  await desk.check();
  assert.equal(desk.lastTrade().qty, 10);
});

test("an expired stop is reported once, and again only after it came back", async () => {
  const desk = createDesk();
  const bought = await boughtWithoutStop(desk);
  const bracket = desk.broker.orders.get(bought.broker_order_id!)!;
  await desk.check();
  await desk.check();
  const restarted = createDesk({ db: desk.db, broker: desk.broker });
  await syncWithBroker(restarted.flow);
  assert.equal(warnings(desk).length, 1);
  assert.match(warnings(desk)[0]!, /10 shares of AAPL/);

  bracket.stop_loss = dec(140);
  await desk.check();
  bracket.stop_loss = null;
  await desk.check();
  assert.equal(warnings(desk).length, 2);
});

test("a manual close at work is not a missing stop, a failed one is", async () => {
  const desk = createDesk();
  await boughtWithoutStop(desk);
  const closeId = insertOrder(desk.db, {
    ticker: "AAPL", side: "sell", draft: { side: "sell", kind: "manual_close" }, draftHash: "manual",
    approvalStatus: "approved", clientOrderId: "close-aapl-1", brokerOrderId: "sale-1", status: "submitted",
  });
  await desk.check();
  assert.deepEqual(warnings(desk), []);
  desk.db.run("UPDATE orders SET status = 'submitting', broker_order_id = NULL WHERE id = ?", closeId);
  await desk.check();
  assert.equal(warnings(desk).length, 1);
});

test("the stops are read at most every five minutes, and at a halt", async () => {
  let now = new Date("2026-06-01T10:00:00Z").getTime();
  const desk = createDesk({ clock: () => new Date(now) });
  await desk.buy();
  let reads = 0;
  const read = desk.broker.liveStopQuantity.bind(desk.broker);
  desk.broker.liveStopQuantity = (id) => (reads++, read(id));

  now += 299_000;
  await syncWithBroker(desk.flow);
  assert.equal(reads, 0);
  now += 1000;
  await syncWithBroker(desk.flow);
  assert.equal(reads, 1);
  await haltTrading(desk.flow);
  assert.equal(reads, 2);
});

/** A buy sent on Monday 1 June and still working. */
async function oldBuy(desk: Desk) {
  const bought = await desk.send();
  desk.db.run("UPDATE orders SET created_ts = '2026-06-01T15:00:00Z' WHERE id = ?", bought.order_id);
  return bought;
}
/** Schedules a future check of a ticker. */
const scheduleCheck = (desk: Desk, whenTs = "2026-06-03T00:00:00Z", chat = "AAPL", source = "agent") =>
  enqueueScheduledTask(desk.db, { agent: "portfolio_manager", chat, whenTs, source, reason: "Next check" });

test("an unfilled buy is cancelled when the check of its ticker is due", async () => {
  const desk = createDesk();
  const bought = await oldBuy(desk);
  scheduleCheck(desk);
  await cancelBuysAtCheck(desk.flow, new Date().toISOString());
  assert.equal(desk.status(bought), "cancelled");
  assert.deepEqual(desk.broker.cancelled_orders, [bought.broker_order_id]);
});

for (const [name, when, ticker, source] of [
  ["not due yet", "2999-01-01T00:00:00Z", "AAPL", "agent"],
  ["the check that led to this buy", "2026-05-29T00:00:00Z", "AAPL", "agent"],
  ["of another ticker", "2026-06-03T00:00:00Z", "MSFT", "agent"],
  ["not of an agent", "2026-06-03T00:00:00Z", "AAPL", "alert_price"],
] as const) {
  test(`a task ${name} does not end the buy`, async () => {
    const desk = createDesk();
    const bought = await oldBuy(desk);
    scheduleCheck(desk, when, ticker, source);
    await syncWithBroker(desk.flow);
    assert.equal(desk.status(bought), "submitted");
  });
}

test("the check leaves filled buys and sells alone", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const sold = await desk.sell("160");
  desk.db.run("UPDATE orders SET created_ts = '2026-06-01T15:00:00Z'");
  scheduleCheck(desk);
  await syncWithBroker(desk.flow);
  assert.deepEqual(desk.broker.cancelled_orders, []);
  assert.deepEqual([desk.status(bought), desk.status(sold)], ["filled", "submitted"]);
});

test("a check cancel the broker does not take is tried again and reported once", async () => {
  const desk = createDesk();
  const bought = await oldBuy(desk);
  scheduleCheck(desk);
  const restore = breakMethod(desk.broker, "getOrder");
  await syncWithBroker(desk.flow);
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(bought), "submitted");
  assert.equal(desk.inbox("cancel_failed").length, 1);
  restore();
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(bought), "cancelled");
});

test("the filled part of a buy ended by its check stays in the trade with one warning", async () => {
  const desk = createDesk();
  desk.broker.positions = [position("AAPL", 4)];
  const bought = await oldBuy(desk);
  scheduleCheck(desk);
  Object.assign(desk.broker.orders.get(bought.broker_order_id!)!, {
    status: "partially_filled", filled_quantity: dec(4), average_fill_price: dec(149),
  });
  desk.broker.positions = [position("AAPL", 4)];

  await syncWithBroker(desk.flow);
  await syncWithBroker(desk.flow);

  assert.equal(desk.status(bought), "cancelled");
  assert.equal(desk.lastTrade().qty, 4);
  assert.equal(warnings(desk).length, 1);
});

test("a fill whose trade cannot be saved is not marked filled, and is applied at the next sync", async () => {
  const desk = createDesk();
  const sent = await desk.send();
  desk.broker.fillOrder(sent.broker_order_id!);
  desk.db.run("CREATE TRIGGER no_trades BEFORE INSERT ON trades BEGIN SELECT RAISE(ABORT, 'disk full'); END");

  await syncWithBroker(desk.flow);
  assert.deepEqual([desk.status(sent), desk.lastTrade()], ["submitted", undefined]);

  desk.db.run("DROP TRIGGER no_trades");
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(sent), "filled");
  assert.equal(desk.lastTrade().qty, 10);
});
