/** The halt cancels every order still working at the broker and records only what the broker confirms. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { dec } from "../../src/decimal.ts";
import { applyUpdate, haltTrading, resumeTrading, syncWithBroker } from "../../src/execution/order-flow.ts";
import { isHalted } from "../../src/execution/system-halt.ts";
import { insertOrder } from "../../src/storage/office/orders.ts";
import { breakMethod, BUY, createDesk } from "./desk.ts";

type Desk = ReturnType<typeof createDesk>;
const options = { timeout: 2000 }; // a halt that deadlocks on the order lock must fail, not hang

/** A buy whose submission times out: it stays "submitting" without a broker id. */
async function uncertainBuy(desk: Desk, reachesBroker: boolean) {
  const submit = desk.broker.submitBracket.bind(desk.broker);
  desk.broker.submitBracket = async (request) => {
    if (reachesBroker) await submit(request);
    throw new Error("timeout");
  };
  const restore = breakMethod(desk.broker, "findByClientId", "timeout");
  const bought = await desk.send();
  restore();
  delete (desk.broker as any).submitBracket;
  assert.equal(bought.status, "submitting");
  return bought;
}

/** A limit close working at the broker, as closePosition leaves it: no stop and no target any more. */
async function manualClose(desk: Desk): Promise<number> {
  await desk.broker.submitBracket({
    client_order_id: "close-aapl-1", symbol: "AAPL", side: "sell", qty: dec(10), limit_price: dec(165),
    take_profit: null as never, stop_loss: null as never,
  });
  return insertOrder(desk.db, {
    ticker: "AAPL", side: "sell", draft: { symbol: "AAPL", side: "sell", kind: "manual_close", quantity: "10" },
    draftHash: "manual", approvalStatus: "approved", clientOrderId: "close-aapl-1", status: "submitting",
  });
}

test("halt without cancelling leaves orders alone, also at the next syncs", options, async () => {
  const desk = createDesk();
  const bought = await desk.send();
  await haltTrading(desk.flow, false);
  await syncWithBroker(desk.flow);
  assert.deepEqual(desk.broker.cancelled_orders, []);
  assert.equal(desk.status(bought), "submitted");
});

test("a failed cancel keeps the order, is reported once and tried again", options, async () => {
  const desk = createDesk();
  const bought = await desk.send();
  const restore = breakMethod(desk.broker, "cancel");
  await haltTrading(desk.flow);
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(bought), "submitted");
  assert.equal(desk.inbox("cancel_failed").length, 1);
  assert.ok(desk.inbox("cancel_failed")[0]!.includes(bought.client_order_id!));

  restore();
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(bought), "cancelled");
});

test("a cancel the broker has not confirmed is not recorded", options, async () => {
  const desk = createDesk();
  const bought = await desk.send();
  desk.broker.cancel = async () => {};
  await haltTrading(desk.flow);
  assert.equal(desk.status(bought), "submitted");
});

test("an order with an unknown status is cancelled", options, async () => {
  const desk = createDesk();
  const bought = await desk.send();
  desk.broker.orders.get(bought.broker_order_id!)!.status = "accepted_for_bidding";
  await haltTrading(desk.flow);
  assert.equal(desk.status(bought), "cancelled");
});

test("an uncertain buy that reached the broker is cancelled", options, async () => {
  const desk = createDesk();
  const bought = await uncertainBuy(desk, true);
  await haltTrading(desk.flow);
  assert.equal(desk.status(bought), "cancelled");
  assert.equal(desk.broker.cancelled_orders.length, 1);
});

test("a buy that reaches the broker after the halt is cancelled at the next sync", options, async () => {
  const desk = createDesk();
  const bought = await uncertainBuy(desk, false);
  await haltTrading(desk.flow);
  assert.equal(desk.status(bought), "submitting");
  assert.match(desk.inbox("cancel_failed")[0]!, /not found/);

  await desk.broker.submitBracket({
    client_order_id: bought.client_order_id!, symbol: "AAPL", side: "buy", qty: BUY.quantity,
    limit_price: BUY.entry, take_profit: BUY.takeProfit!, stop_loss: BUY.stop!,
  });
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(bought), "cancelled");
});

test("a halt arriving while the broker takes the order cancels it right after", options, async () => {
  const desk = createDesk();
  const submit = desk.broker.submitBracket.bind(desk.broker);
  let halting: Promise<void> | undefined;
  desk.broker.submitBracket = async (request) => {
    halting = haltTrading(desk.flow);
    assert.ok(isHalted(desk.db), "the flag is saved at once, without waiting for the lock");
    return submit(request);
  };

  const bought = await desk.send();
  await halting;

  assert.equal(desk.status(bought), "cancelled");
});

test("a halt arriving before the order is sent stops it", options, async () => {
  const desk = createDesk();
  let halting: Promise<void> | undefined;
  desk.broker.findByClientId = async () => {
    halting ??= haltTrading(desk.flow, false);
    return null;
  };

  const bought = await desk.send();
  await halting;

  assert.deepEqual([bought.status, desk.status(bought), desk.broker.orders.size], ["deferred", "deferred", 0]);
});

test("a restart while halted goes on cancelling", options, async () => {
  const desk = createDesk();
  const bought = await uncertainBuy(desk, true);
  breakMethod(desk.broker, "findByClientId");
  await haltTrading(desk.flow);
  assert.equal(desk.status(bought), "submitting");

  delete (desk.broker as any).findByClientId;
  const restarted = createDesk({ db: desk.db, broker: desk.broker });
  await syncWithBroker(restarted.flow);
  assert.equal(restarted.status(bought), "cancelled");
});

test("nothing is cancelled after the resume", options, async () => {
  const desk = createDesk();
  await haltTrading(desk.flow);
  resumeTrading(desk.flow);
  const bought = await desk.send();
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(bought), "submitted");
});

test("an order filled before the cancel is filled and opens its trade", options, async () => {
  const desk = createDesk();
  const bought = await desk.send();
  desk.broker.fillOrder(bought.broker_order_id!);
  await haltTrading(desk.flow);
  assert.deepEqual(desk.broker.cancelled_orders, []);
  assert.equal(desk.status(bought), "filled");
  assert.equal(desk.lastTrade().qty, 10);
});

test("the filled part of a cancelled buy becomes a trade reported without a stop", options, async () => {
  const desk = createDesk();
  const bought = await desk.send();
  const order = desk.broker.orders.get(bought.broker_order_id!)!;
  Object.assign(order, { status: "partially_filled", filled_quantity: dec(4), average_fill_price: dec("149.5") });

  await haltTrading(desk.flow);
  await syncWithBroker(desk.flow);

  assert.equal(desk.status(bought), "cancelled");
  const trade = desk.lastTrade();
  assert.deepEqual([trade.qty, trade.entry_price, trade.closed_ts], [4, 149.5, null]);
  assert.equal(desk.inbox("position_without_stop").length, 1);
  assert.match(desk.inbox("position_without_stop")[0]!, /4 shares of AAPL/);
});

test("the stream reports the cancel of a partly filled buy", options, async () => {
  const desk = createDesk();
  const bought = await desk.send();

  await applyUpdate(desk.flow, {
    event: "canceled", timestamp: "2026-06-02T10:00:00Z", price: null, qty: null,
    order: {
      id: bought.broker_order_id!, client_order_id: bought.client_order_id!, symbol: "AAPL", side: "buy",
      order_type: "limit", quantity: dec(10), filled_quantity: dec(4), average_fill_price: dec("149.5"),
    },
  });

  assert.equal(desk.status(bought), "cancelled");
  assert.equal(desk.lastTrade().qty, 4);
});

test("a cancelled manual close says that the position has no stop", options, async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  desk.broker.orders.get(bought.broker_order_id!)!.stop_loss = null;
  const closeId = await manualClose(desk);

  await haltTrading(desk.flow);

  assert.equal(desk.order(closeId).status, "cancelled");
  assert.equal(desk.lastTrade().closed_ts, null);
  assert.equal(desk.inbox("position_without_stop").length, 1);
  assert.match(desk.inbox("position_without_stop")[0]!, /10 shares of AAPL/);
});

test("the sold part of a cancelled manual close is recorded", options, async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  desk.broker.orders.get(bought.broker_order_id!)!.stop_loss = null;
  await manualClose(desk);
  const sale = (await desk.broker.findByClientId("close-aapl-1"))!;
  Object.assign(sale, { status: "partially_filled", filled_quantity: dec(3), average_fill_price: dec(165) });

  await haltTrading(desk.flow);

  assert.deepEqual([desk.lastTrade().closed_qty, desk.lastTrade().closed_ts], [3, null]);
  assert.match(desk.inbox("position_without_stop")[0]!, /7 shares/);
});

test("a PM sell is undone and the stop stays", options, async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  await desk.sell("160");
  const sold = await desk.sell("155");

  await haltTrading(desk.flow);

  const bracket = desk.broker.orders.get(bought.broker_order_id!)!;
  assert.deepEqual(desk.broker.cancelled_orders, []);
  assert.deepEqual([String(bracket.take_profit), String(bracket.stop_loss)], ["170", "140"]);
  assert.equal(desk.status(sold), "cancelled");
  assert.equal(desk.lastTrade().target_price, 170);
});

test("a PM sell whose previous target is unknown is left and reported", options, async () => {
  const desk = createDesk();
  await desk.buy();
  const sold = await desk.sell("160");
  desk.db.run(
    "UPDATE order_events SET detail_json = json_remove(detail_json, '$.original_target') WHERE event = 'tp_modified_for_sell'",
  );

  await haltTrading(desk.flow);
  await syncWithBroker(desk.flow);

  assert.equal(desk.status(sold), "submitted");
  assert.deepEqual([desk.broker.cancelled_orders.length, desk.broker.modified_take_profits.length], [0, 1]);
  assert.equal(desk.inbox("cancel_failed").length, 1);
});

test("a PM sell the broker does not undo is tried again", options, async () => {
  const desk = createDesk();
  const bought = await desk.buy();
  const sold = await desk.sell("160");
  const restore = breakMethod(desk.broker, "moveTakeProfit");
  await haltTrading(desk.flow);
  assert.deepEqual([desk.status(sold), desk.lastTrade().target_price], ["submitted", 160]);

  restore();
  await syncWithBroker(desk.flow);
  assert.equal(desk.status(sold), "cancelled");
  assert.equal(String(desk.broker.orders.get(bought.broker_order_id!)!.take_profit), "170");
});

test("the halt stays on even if cancelling breaks", options, async () => {
  const desk = createDesk();
  desk.broker.liveExits = async () => null as never;

  await haltTrading(desk.flow);

  assert.ok(isHalted(desk.db));
  assert.equal(desk.inbox("cancel_failed").length, 1);
});
