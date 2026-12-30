/** A PM sell moves the bracket's take profit: again on the same position, and on the next one. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { dec } from "../../src/decimal.ts";
import { applyUpdate, approveOrder, syncWithBroker } from "../../src/execution/order-flow.ts";
import { setExitLevels } from "../../src/execution/trade-exits.ts";
import { getOpenTrade } from "../../src/execution/trade-manager.ts";
import { insertOrder, updateOrderStatus } from "../../src/storage/office/orders.ts";
import { breakMethod, BUY, createDesk, draftOf } from "./desk.ts";

type Desk = ReturnType<typeof createDesk>;

/** Simulates a sell fill arriving from the broker stream. */
function streamFill(desk: Desk, id: string, price: number, orderType: string, order: object = {}) {
  return applyUpdate(desk.flow, {
    event: "fill", price: dec(price), qty: dec(10), timestamp: "2026-06-02T10:00:00Z",
    order: { id, client_order_id: `broker-${id}`, symbol: "AAPL", side: "sell", order_type: orderType, ...order },
  });
}

/** The target price saved before a sell moved it. */
const originalTarget = (desk: Desk, orderId: number) =>
  JSON.parse(desk.orderEvents(orderId).find((e) => e.event === "tp_modified_for_sell")!.detail_json).original_target;

/** Changes the target of the AAPL trade. */
const moveTargetByHand = (desk: Desk) => setExitLevels(desk.flow.trades, "AAPL", { target: dec(175) });

/** Adds a manual close order. */
function insertManualClose(desk: Desk, brokerOrderId: string | null): number {
  return insertOrder(desk.db, {
    ticker: "AAPL", side: "sell", draft: { symbol: "AAPL", side: "sell", kind: "manual_close" }, draftHash: "manual",
    approvalStatus: "approved", clientOrderId: "close-aapl-1", brokerOrderId,
    status: brokerOrderId ? "submitted" : "submitting",
  });
}

test("a sell carries the id of the take-profit order, not of the entry", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const sold = await desk.sell("160");
  assert.equal(sold.status, "submitted");
  assert.notEqual(sold.broker_order_id, bought.broker_order_id);
  assert.equal(sold.broker_order_id, desk.broker.take_profit_legs.get(bought.broker_order_id!));
  assert.deepEqual(desk.broker.modified_take_profits.map(([id, tp]) => [id, String(tp)]), [[bought.broker_order_id, "160"]]);
  assert.equal(desk.order(sold).broker_order_id, sold.broker_order_id);
});

test("a second sell moves the target again and supersedes the first", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const first = await desk.sell("160");
  await syncWithBroker(desk.flow);

  const second = await desk.sell("155");

  assert.equal(second.status, "submitted");
  assert.equal(String(desk.broker.orders.get(bought.broker_order_id!)!.take_profit), "155");
  assert.deepEqual(desk.broker.cancelled_orders, []); // cancelling a bracket order would remove the stop too
  assert.equal(desk.status(first), "superseded");
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(second), "submitted");
});

test("the sell that fills closes the trade as a PM sell", async () => {
  const desk = createDesk();
  await desk.buy();
  const sold = await desk.sell("160");
  await syncWithBroker(desk.flow);
  assert.ok(getOpenTrade(desk.db, "AAPL"), "the filled entry is not a filled sell");
  desk.broker.fillOrder(sold.broker_order_id!, 160);

  await syncWithBroker(desk.flow);

  assert.equal(desk.status(sold), "filled");
  assert.deepEqual([desk.lastTrade().exit_reason, desk.lastTrade().exit_price], ["pm_sell", 160]);
});

test("a sell filled in pieces closes the whole trade at the average price", async () => {
  const desk = createDesk();
  await desk.buy();
  const sold = await desk.sell("160");

  await applyUpdate(desk.flow, {
    event: "fill", price: dec(161), qty: dec(6), timestamp: "2026-06-02T10:00:00Z",
    order: {
      id: sold.broker_order_id!, symbol: "AAPL", side: "sell", order_type: "limit",
      filled_quantity: dec(10), average_fill_price: dec("160.4"),
    },
  });

  assert.notEqual(desk.lastTrade().closed_ts, null);
  assert.equal(desk.lastTrade().exit_price, 160.4);
});

for (const [orderType, price, status] of [["limit", 160, "filled"], ["limit", 145, "filled"], ["stop", 140, "cancelled"]] as const) {
  test(`a sell ends ${status} when a ${orderType} leg at ${price} closes the trade`, async () => {
    const desk = createDesk();
    await desk.buy();
    const sold = await desk.sell("160");

    await streamFill(desk, "leg-1", price, orderType);
    await syncWithBroker(desk.flow);

    assert.equal(desk.lastTrade().exit_price, price);
    assert.equal(desk.status(sold), status);
  });
}

test("a sell works on the next position bought before a sync", async () => {
  const desk = createDesk();
  await desk.buy();
  const first = await desk.sell("160");
  await streamFill(desk, "stop-leg", 140, "stop");
  desk.broker.orders.get(first.broker_order_id!)!.status = "cancelled";

  await desk.buy("148");
  const second = await desk.sell("158");

  assert.equal(second.status, "submitted");
  await syncWithBroker(desk.flow);
  assert.deepEqual([desk.status(first), desk.status(second)], ["cancelled", "submitted"]);
  assert.ok(getOpenTrade(desk.db, "AAPL"));
});

test("an old sell row, stored with the bracket id, does not block the next sell", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const old = await desk.sell("160");
  updateOrderStatus(desk.db, { orderId: old.order_id!, status: "submitted", brokerOrderId: bought.broker_order_id });
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(old), "submitted");

  assert.equal((await desk.sell("155")).status, "submitted");
  assert.equal(desk.status(old), "superseded");
});

test("an old sell row ends with its own trade, not with the newest one", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const old = await desk.sell("160");
  updateOrderStatus(desk.db, { orderId: old.order_id!, status: "submitted", brokerOrderId: bought.broker_order_id });
  await streamFill(desk, "stop-leg", 140, "stop");

  await desk.buy("148");

  assert.equal(desk.status(old), "cancelled");
});

test("a target moved by hand supersedes the sell", async () => {
  const desk = createDesk();
  await desk.buy();
  const sold = await desk.sell("160");
  await moveTargetByHand(desk);
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(sold), "superseded");
});

test("a target the broker refuses to move defers the sell and keeps the first", async () => {
  const desk = createDesk();
  await desk.buy();
  const first = await desk.sell("160");
  breakMethod(desk.broker, "moveTakeProfit");

  const second = await desk.sell("155");

  assert.deepEqual([second.status, desk.status(second), desk.status(first)], ["deferred", "deferred", "submitted"]);
  assert.match(second.reasons[0]!, /network down/);
});

test("a manual close in progress is never cancelled or replaced", async () => {
  const desk = createDesk();
  await desk.buy();
  const closeId = insertManualClose(desk, "manual-1");

  const sold = await desk.sell("155");

  assert.equal(sold.status, "deferred");
  assert.match(sold.reasons[0]!, /close of this position is already in progress/);
  assert.deepEqual([desk.broker.cancelled_orders.length, desk.broker.modified_take_profits.length], [0, 0]);
  assert.equal(desk.order(closeId).status, "submitted");
});

test("a manual close that never reached the broker does not block sells", async () => {
  const desk = createDesk();
  await desk.buy();
  insertManualClose(desk, null);
  assert.equal((await desk.sell("155")).status, "submitted");
});

test("a manual close that cannot be read defers the sell", async () => {
  const desk = createDesk();
  await desk.buy();
  insertManualClose(desk, null);
  const find = desk.broker.findByClientId.bind(desk.broker);
  desk.broker.findByClientId = async (cid) => {
    if (cid.startsWith("close-")) throw new Error("network down");
    return find(cid);
  };

  assert.equal((await desk.sell("155")).status, "deferred");
  assert.equal(desk.broker.modified_take_profits.length, 0);
});

test("an approved sell replaces the earlier one only when it is sent", async () => {
  const desk = createDesk();
  await desk.buy();
  const first = await desk.sell("160");
  desk.flow.approvalMode = "manual";

  const waiting = await desk.sell("155");
  assert.deepEqual([waiting.status, desk.status(first)], ["pending", "submitted"]);
  await approveOrder(desk.flow, waiting.order_id!);

  assert.deepEqual([desk.status(waiting), desk.status(first)], ["submitted", "superseded"]);
  assert.ok(!desk.eventNames(waiting.order_id!).includes("superseded"));
});

test("the same sell twice changes the broker once", async () => {
  const desk = createDesk();
  await desk.buy();
  const first = await desk.sell("160");
  const again = await desk.sell("160");
  assert.deepEqual([again.status, again.order_id], ["submitted", first.order_id]);
  assert.equal(desk.broker.modified_take_profits.length, 1);
});

test("the same sell on a new position moves the new bracket", async () => {
  const desk = createDesk();
  await desk.buy();
  const first = await desk.sell("160");
  await streamFill(desk, "stop-leg", 140, "stop");
  desk.broker.orders.get(first.broker_order_id!)!.status = "cancelled";
  // No sync runs: the old sell is still "submitted" when the same draft comes back.
  const bought = await desk.send(BUY);
  desk.broker.fillOrder(bought.broker_order_id!);
  await applyUpdate(desk.flow, {
    event: "fill", price: dec(150), qty: dec(10), timestamp: "2026-06-02T11:00:00Z",
    order: { id: bought.broker_order_id!, symbol: "AAPL", side: "buy", order_type: "limit" },
  });

  const second = await desk.send(draftOf({ side: "sell", entry: "160" }));

  assert.notEqual(second.order_id, first.order_id);
  assert.equal(desk.broker.modified_take_profits.at(-1)![0], bought.broker_order_id);
  assert.deepEqual([desk.status(first), desk.status(second)], ["superseded", "submitted"]);
});

test("the same sell after a target moved by hand moves it again", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const first = await desk.sell("160");
  await moveTargetByHand(desk);
  const second = await desk.sell("160");
  assert.notEqual(second.order_id, first.order_id);
  assert.equal(String(desk.broker.orders.get(bought.broker_order_id!)!.take_profit), "160");
});

test("the same sell is deferred when the earlier one cannot be read", async () => {
  const desk = createDesk();
  await desk.buy();
  const first = await desk.sell("160");
  breakMethod(desk.broker, "getOrder");

  const second = await desk.sell("160");

  assert.equal(second.status, "deferred");
  assert.match(second.reasons[0]!, /network down/);
  assert.equal(desk.broker.modified_take_profits.length, 1);
  assert.equal(desk.status(first), "submitted");
});

test("a sell updates the target of the trade and remembers the original", async () => {
  const desk = createDesk();
  await desk.buy();
  assert.equal(desk.lastTrade().target_price, 170);
  const first = await desk.sell("160");
  assert.equal(desk.lastTrade().target_price, 160);
  const second = await desk.sell("155");
  assert.equal(desk.lastTrade().target_price, 155);
  assert.deepEqual([originalTarget(desk, first.order_id!), originalTarget(desk, second.order_id!)], [170, 170]);
});

test("a target moved by hand becomes the original of the next sell", async () => {
  const desk = createDesk();
  await desk.buy();
  await desk.sell("160");
  await moveTargetByHand(desk);
  const sold = await desk.sell("155");
  assert.equal(originalTarget(desk, sold.order_id!), 175);
});

/** A PM sell of part of the 10 AAPL held; market price 155. */
const sellPart = (desk: Desk, quantity: string) => {
  desk.broker.market_prices.set("AAPL", dec(155));
  return desk.send(draftOf({ side: "sell", entry: "160", quantity }));
};

test("a sell of part of the position sells that part now and protects the rest as before", async () => {
  const desk = createDesk();
  const bought = await desk.buy();

  const sold = await sellPart(desk, "4");

  assert.deepEqual([sold.status, desk.status(sold)], ["filled", "filled"]);
  assert.deepEqual(desk.broker.closed_positions.map((c) => [String(c.qty), String(c.price)]), [["4", "155"]]);
  const trade = getOpenTrade(desk.db, "AAPL")!;
  assert.deepEqual([trade.closed_qty, trade.realized_pnl, trade.target_price], [4, 20, 170]);
  const rest = desk.broker.orders.get(desk.order(bought).broker_order_id!)!;
  assert.deepEqual([rest.quantity, rest.stop_loss, rest.take_profit].map(String), ["6", "140", "170"]);
  assert.equal(desk.broker.modified_take_profits.length, 0);
  assert.equal(desk.db.all("SELECT id FROM orders WHERE side = 'sell'").length, 1);
});

test("a partial sell after a full one gives the rest its original target back", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const full = await desk.sell("160");

  await sellPart(desk, "4");

  assert.equal(desk.status(full), "superseded");
  assert.equal(String(desk.broker.orders.get(desk.order(bought).broker_order_id!)!.take_profit), "170");
  assert.equal(getOpenTrade(desk.db, "AAPL")!.target_price, 170);
});

test("a partial sell waits for approval when the user asked to approve orders", async () => {
  const desk = createDesk();
  await desk.buy();
  desk.flow.approvalMode = "manual";
  const sold = await sellPart(desk, "4");
  assert.deepEqual([sold.status, desk.broker.closed_positions.length], ["pending", 0]);
  assert.equal((await approveOrder(desk.flow, sold.order_id!)).status, "filled");
  assert.equal(desk.lastTrade().closed_qty, 4);
});

test("a partial sell still at the broker is not repeated, and its fill is counted once", async () => {
  const desk = createDesk();
  await desk.buy();
  const fake = desk.broker.closePosition.bind(desk.broker);
  desk.broker.closePosition = async (request) => {
    const result = await fake(request);
    desk.broker.orders.get(result.broker_order_id!)!.status = "accepted"; // market closed: it waits
    return { ...result, status: "submitted", fill_price: null, filled_qty: null };
  };
  const sold = await sellPart(desk, "4");
  assert.equal(desk.status(sold), "submitted");
  const again = await sellPart(desk, "4");
  assert.match(again.reasons.join(), /already in progress/);
  await desk.check();
  assert.deepEqual(desk.inbox("position_without_stop"), []);

  desk.broker.fillOrder(sold.broker_order_id!);
  await syncWithBroker(desk.flow);
  await syncWithBroker(desk.flow);
  assert.deepEqual([desk.status(sold), desk.lastTrade().closed_qty, desk.lastTrade().closed_ts], ["filled", 4, null]);
});

test("a partial sell the broker refuses leaves the whole position protected", async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  desk.broker.refuse_closes = "insufficient qty";
  const sold = await sellPart(desk, "4");
  assert.deepEqual([sold.status, desk.status(sold)], ["rejected", "rejected"]);
  assert.match(sold.reasons.join(), /insufficient qty/);
  const rest = desk.broker.orders.get(desk.order(bought).broker_order_id!)!;
  assert.deepEqual([rest.quantity, rest.stop_loss].map(String), ["10", "140"]);
  assert.equal(desk.lastTrade().closed_qty ?? 0, 0);
});

test("a partial sell is not sent when the rest could not be protected", async () => {
  const desk = createDesk();
  await desk.buy();
  desk.db.run("UPDATE trades SET stop_price = NULL");
  const sold = await sellPart(desk, "4");
  assert.equal(sold.status, "deferred");
  assert.equal(desk.broker.closed_positions.length, 0);
});

test("a sell of more than the position holds is refused", async () => {
  const desk = createDesk();
  await desk.buy();
  assert.match((await sellPart(desk, "11")).reasons.join(), /exceeds held position/);
});
