import assert from "node:assert/strict";
import { test } from "node:test";

import { BrokerRejected, BrokerUnavailable } from "../../src/brokers/types.ts";
import { dec } from "../../src/decimal.ts";
import { buildOrderDraft, draftHash, orderDraft, parseDraftJson } from "../../src/execution/order-draft.ts";
import {
  approveOrder, expirePendingOrders, rejectOrder, releaseQueuedOrders, resumeTrading, haltTrading,
  submitAcceptedOrder, syncWithBroker,
} from "../../src/execution/order-flow.ts";
import { gateOrderFor } from "../../src/execution/order-types.ts";
import { insertOrder, updateOrderStatus } from "../../src/storage/office/orders.ts";
import { breakMethod, BUY, context, createDesk, draftOf } from "./desk.ts";

const OTHER = draftOf({ take_profit: "175" });

test("gate order: a buy needs real levels, a sell sets them to the entry", () => {
  const buy = gateOrderFor(BUY, "Tech");
  assert.deepEqual([String(buy.stop), String(buy.takeProfit), buy.sector], ["140", "170", "Tech"]);
  assert.throws(() => gateOrderFor(draftOf({ stop: null }), ""), /stop and a take profit/);
  assert.throws(() => gateOrderFor(draftOf({ take_profit: null }), ""), /stop and a take profit/);
  const sell = gateOrderFor(draftOf({ side: "sell" }), "");
  assert.deepEqual([String(sell.stop), String(sell.takeProfit)], ["150", "150"]);
});

test("auto mode writes the row, then sends the bracket", async () => {
  const desk = createDesk();
  let atSend: string | undefined;
  const submit = desk.broker.submitBracket.bind(desk.broker);
  desk.broker.submitBracket = async (request) => {
    atSend = desk.db.get<{ status: string }>(
      "SELECT status FROM orders WHERE client_order_id = ?", request.client_order_id,
    )?.status;
    return submit(request);
  };

  const sent = await desk.send();

  assert.equal(atSend, "submitting");
  assert.equal(sent.status, "submitted");
  const atBroker = desk.broker.orders.get(sent.broker_order_id!)!;
  assert.deepEqual(
    [atBroker.symbol, atBroker.side, String(atBroker.limit_price), String(atBroker.take_profit), String(atBroker.stop_loss)],
    ["AAPL", "buy", "150", "170", "140"],
  );
  const row = desk.order(sent);
  assert.deepEqual([row.status, row.approval_status, row.broker_order_id], ["submitted", "auto", sent.broker_order_id]);
  assert.match(row.client_order_id, /^ord-aapl-buy-[0-9a-f]{8}-[0-9a-f]{6}$/);
  assert.deepEqual(desk.eventNames(sent.order_id!), ["created", "submitted"]);
  const created = desk.published().find((event) => event.type === "order.created")!;
  assert.deepEqual([created.actor, created.payload.status], ["order_flow", "pending"]);
});

test("the Risk Gate defers, and an order it cannot judge is deferred too", async () => {
  const desk = createDesk();
  const poor = await submitAcceptedOrder(desk.flow, {
    ticker: "AAPL", action: "accept", draft: BUY, context: context({ cash: dec(1000) }),
  });
  const unreadable = await submitAcceptedOrder(desk.flow, {
    ticker: "AAPL", action: "accept", draft: BUY, context: context({ equity: dec(0) }),
  });
  const stopless = await desk.send(draftOf({ stop: null }));

  assert.deepEqual([poor.status, unreadable.status, stopless.status], ["deferred", "deferred", "deferred"]);
  assert.match(poor.reasons.join(), /Cash after order/);
  assert.match(unreadable.reasons.join(), /equity must be positive/);
  assert.match(stopless.reasons.join(), /stop and a take profit/);
  assert.equal(desk.broker.orders.size, 0);
  assert.equal(desk.db.all("SELECT * FROM orders").length, 0);
});

test("manual mode queues; approval sends and publishes one event", async () => {
  const desk = createDesk();
  desk.flow.approvalMode = "manual";
  const waiting = await desk.send();
  assert.equal(waiting.status, "pending");
  assert.equal(desk.broker.orders.size, 0);
  assert.equal(desk.order(waiting).draft_hash, draftHash(BUY));

  const approved = await approveOrder(desk.flow, waiting.order_id!, { draft: BUY, context: context() });

  assert.equal(approved.status, "submitted");
  assert.deepEqual([desk.order(waiting).approval_status, desk.order(waiting).status], ["approved", "submitted"]);
  assert.equal(desk.published().filter((event) => event.type === "order.approved").length, 1);
  assert.equal((await approveOrder(desk.flow, waiting.order_id!)).status, "deferred");
  assert.equal(desk.broker.orders.size, 1);
});

test("approval fails on a changed draft, and runs the Risk Gate again", async () => {
  const desk = createDesk();
  desk.flow.approvalMode = "manual";
  const changed = await desk.send();
  const refused = await approveOrder(desk.flow, changed.order_id!, { draft: OTHER });
  assert.deepEqual(refused.reasons, ["Draft hash changed"]);
  assert.equal(desk.order(changed).approval_status, "rejected");

  const full = await desk.send();
  const blocked = await approveOrder(desk.flow, full.order_id!, { context: context({ positions: new Map(), positionQuantities: new Map(), openPositionsCount: 30 }) });
  assert.match(blocked.reasons.join(), /Max open positions reached/);
  assert.equal(desk.order(full).status, "deferred");
  assert.equal(desk.broker.orders.size, 0);
});

test("a draft stored by the Python engine keeps its hash and is sent as stored", async () => {
  const desk = createDesk();
  const json = '{"symbol": "AAPL", "side": "buy", "entry": "150.50", "stop": "140.00", "take_profit": "171.00", ' +
    '"quantity": "10", "risk_reward": "1.952380952380952380952380952", "risk_amount": "105.00", "notional": "1505.00", "atr": "5.25"}';
  const hash = draftHash(orderDraft(parseDraftJson(json)));
  const id = insertOrder(desk.db, {
    ticker: "AAPL", side: "buy", draft: json, draftHash: hash, approvalStatus: "pending",
    clientOrderId: "ord-old", status: "pending",
  });

  const approved = await approveOrder(desk.flow, id, { draft: orderDraft(parseDraftJson(json)) });

  assert.equal(approved.status, "submitted");
  assert.equal(String(desk.broker.orders.get(approved.broker_order_id!)!.limit_price), "150.5");
});

test("rejecting records the reason and tells the PM", async () => {
  const desk = createDesk();
  desk.flow.approvalMode = "manual";
  const waiting = await desk.send();

  const outcome = await rejectOrder(desk.flow, waiting.order_id!, "Too volatile");

  assert.deepEqual(outcome.reasons, ["Too volatile"]);
  assert.equal(desk.order(waiting).approval_status, "rejected");
  assert.ok(desk.eventNames(waiting.order_id!).includes("rejected"));
  assert.equal(desk.published().filter((event) => event.type === "order.rejected").length, 1);
  const messages = desk.db.all<{ text: string }>("SELECT text FROM messages");
  assert.match(messages.at(-1)!.text, /Auto-deferred: order rejected\. Reason: Too volatile/);
  assert.match((await rejectOrder(desk.flow, 999)).reasons[0]!, /not found/);
});

test("pending orders expire with an Inbox entry", async () => {
  const desk = createDesk();
  desk.flow.approvalMode = "manual";
  const waiting = await desk.send();

  assert.deepEqual(await expirePendingOrders(desk.flow, "2026-11-18T16:00:00Z"), [waiting.order_id]);
  assert.deepEqual([desk.order(waiting).status, desk.order(waiting).approval_status], ["expired", "expired"]);
  assert.match(desk.inbox("order_expired")[0]!, /AAPL/);
});

test("an id the broker already has is reconciled, not sent again", async () => {
  const desk = createDesk();
  const atBroker = await desk.broker.submitBracket({
    client_order_id: "cid-1", symbol: "AAPL", side: "buy", qty: dec(10), limit_price: dec(150),
    take_profit: dec(170), stop_loss: dec(140),
  });

  const sent = await desk.send(BUY, "cid-1");

  assert.deepEqual([sent.status, sent.broker_order_id, desk.broker.orders.size], ["submitted", atBroker, 1]);
  assert.ok(desk.eventNames(sent.order_id!).includes("reconciled"));
});

test("a closed market does not hold the order back", async () => {
  const desk = createDesk();
  desk.broker.market_open = false;
  assert.equal((await desk.send()).status, "submitted");
});

test("queued orders are released, only the newest one per ticker and side", async () => {
  const desk = createDesk();
  /** Adds a queued order to the database. */
  const queue = (cid: string) => insertOrder(desk.db, {
    ticker: "MSFT", side: "buy", draft: BUY.text, draftHash: draftHash(BUY), approvalStatus: "auto",
    clientOrderId: cid, status: "queued",
  });
  const [first, second] = [queue("cid-1"), queue("cid-2")];

  const released = await releaseQueuedOrders(desk.flow);

  assert.deepEqual(released.map((o) => [o.order_id, o.status]), [[second, "submitted"]]);
  assert.equal(desk.broker.orders.size, 1);
  assert.equal(desk.order(first).status, "superseded");
  assert.ok(desk.eventNames(first).includes("superseded"));
});

test("the same draft again returns the active order", async () => {
  const desk = createDesk();
  const first = await desk.send();
  const second = await desk.send();
  assert.deepEqual([second.status, second.order_id, second.broker_order_id], ["submitted", first.order_id, first.broker_order_id]);
  assert.equal(desk.broker.orders.size, 1);
});

test("two submissions at once reach the broker once", async () => {
  const desk = createDesk();
  const [first, second] = await Promise.all([desk.send(), desk.send()]);
  assert.equal(second.order_id, first.order_id);
  assert.equal(desk.broker.orders.size, 1);
});

test("a new draft cancels and supersedes the old order", async () => {
  const desk = createDesk();
  const first = await desk.send();
  const second = await desk.send(OTHER);

  assert.equal(second.status, "submitted");
  assert.notEqual(second.broker_order_id, first.broker_order_id);
  assert.deepEqual(desk.broker.cancelled_orders, [first.broker_order_id]);
  assert.equal(desk.status(first), "superseded");
  assert.equal(desk.broker.orders.size, 2);
});

for (const [name, spoil, reason] of [
  ["partly filled", (desk: ReturnType<typeof createDesk>, id: string) => {
    desk.broker.fillOrder(id, "150", "5");
    desk.broker.orders.get(id)!.status = "partially_filled";
  }, /partially filled/],
  ["unreadable", (desk: ReturnType<typeof createDesk>) => void breakMethod(desk.broker, "getOrder"), /unknown/],
  ["not cancellable", (desk: ReturnType<typeof createDesk>) => void breakMethod(desk.broker, "cancel"), /cancel failed/],
] as const) {
  test(`an old order that is ${name} is not replaced`, async () => {
    const desk = createDesk();
    const first = await desk.send();
    spoil(desk, first.broker_order_id!);

    const second = await desk.send(OTHER);

    assert.deepEqual([second.status, second.order_id], ["deferred", first.order_id]);
    assert.match(second.reasons.join(), reason);
    assert.equal(desk.status(first), "submitted");
    assert.equal(desk.broker.orders.size, 1);
    assert.deepEqual(desk.broker.cancelled_orders, []);
  });
}

test("halt cancels open orders and blocks new ones until the resume", { timeout: 2000 }, async () => {
  const desk = createDesk();
  const first = await desk.send();

  await haltTrading(desk.flow);

  assert.deepEqual(desk.broker.cancelled_orders, [first.broker_order_id]);
  assert.equal(desk.status(first), "cancelled");
  assert.equal(desk.inbox("halt").length, 1);
  assert.match((await desk.send()).reasons.join(), /halted/);
  resumeTrading(desk.flow);
  assert.equal((await desk.send()).status, "submitted");
  assert.equal(desk.published().filter((event) => event.type === "halt.changed").length, 2);
});

test("an explicit broker rejection is final", async () => {
  const desk = createDesk();
  desk.broker.submitBracket = async () => {
    throw new BrokerRejected("sub-penny increment", 422);
  };

  const sent = await desk.send();

  assert.equal(sent.status, "rejected");
  assert.match(sent.reasons[0]!, /Broker rejected: sub-penny/);
  assert.equal(desk.status(sent), "rejected");
  assert.ok(desk.eventNames(sent.order_id!).includes("broker_error"));
});

for (const error of [new BrokerUnavailable("timeout"), new Error("invalid upstream response")]) {
  test(`${error.message}: the outcome is unknown, the order stays to be reconciled`, async () => {
    const desk = createDesk();
    const submit = desk.broker.submitBracket.bind(desk.broker);
    desk.broker.submitBracket = async () => {
      throw error;
    };
    const restore = breakMethod(desk.broker, "findByClientId");

    const sent = await desk.send();

    assert.deepEqual([sent.status, desk.status(sent), desk.order(sent).broker_order_id], ["submitting", "submitting", null]);
    restore();
    const late = await submit({
      client_order_id: sent.client_order_id!, symbol: "AAPL", side: "buy", qty: dec(10), limit_price: dec(150),
      take_profit: dec(170), stop_loss: dec(140),
    });
    await syncWithBroker(desk.flow);
    assert.deepEqual([desk.status(sent), desk.order(sent).broker_order_id], ["submitted", late]);
  });
}

for (const brokerWord of ["accepted", "new", "partially_filled"]) {
  test(`found after a failed submit as ${brokerWord}: stored with a local status`, async () => {
    const desk = createDesk();
    const submit = desk.broker.submitBracket.bind(desk.broker);
    desk.broker.submitBracket = async (request) => {
      desk.broker.orders.get(await submit(request))!.status = brokerWord;
      throw new BrokerUnavailable("Gateway timeout");
    };

    const sent = await desk.send(BUY, "cid-found");

    assert.deepEqual([sent.status, desk.status(sent)], ["submitted", "submitted"]);
    assert.equal(sent.broker_order_id, desk.broker.client_map.get("cid-found"));
  });
}

test("an order already filled before the submit opens its trade at the sync", async () => {
  const desk = createDesk();
  const id = await desk.broker.submitBracket({
    client_order_id: "cid-filled", symbol: "AAPL", side: "buy", qty: dec(10), limit_price: dec(150),
    take_profit: dec(170), stop_loss: dec(140),
  });
  desk.broker.fillOrder(id);

  const sent = await desk.send(BUY, "cid-filled");

  assert.deepEqual(await syncWithBroker(desk.flow), [sent.order_id]);
  assert.equal(desk.status(sent), "filled");
  assert.equal(desk.lastTrade().entry_order_id, sent.order_id);
});

test("the sync reflects a cancel at the broker, once", async () => {
  const desk = createDesk();
  const sent = await desk.send();
  assert.deepEqual(await syncWithBroker(desk.flow), []);

  desk.broker.orders.get(sent.broker_order_id!)!.status = "canceled";
  assert.deepEqual(await syncWithBroker(desk.flow), [sent.order_id]);
  assert.equal(desk.status(sent), "cancelled");
  assert.ok(desk.eventNames(sent.order_id!).includes("reconciled"));
  assert.deepEqual(await syncWithBroker(desk.flow), []);
});

test("unreadable open orders defer the sell and say why", async () => {
  const desk = createDesk();
  breakMethod(desk.broker, "getOpenOrders", "broker unreachable");
  const sell = buildOrderDraft({
    symbol: "AAPL", side: "sell", currentPrice: "55.0", atr: "3.0", equity: "100000", riskFraction: "0.01",
    kEntry: "0.5", positionQuantity: "10",
  });

  const outcome = await desk.send(sell);

  assert.equal(outcome.status, "deferred");
  assert.match(outcome.reasons.join(), /broker unreachable/);
});

test("an order whose status changed while it was being sent keeps its broker id", async () => {
  const desk = createDesk();
  const submit = desk.broker.submitBracket.bind(desk.broker);
  desk.broker.submitBracket = async (request) => {
    const id = await submit(request);
    const row = desk.db.get<{ id: number }>("SELECT id FROM orders")!;
    updateOrderStatus(desk.db, { orderId: row.id, status: "cancelled" });
    return id;
  };

  const sent = await desk.send();

  assert.deepEqual([desk.order(sent).status, desk.order(sent).broker_order_id], ["cancelled", sent.broker_order_id]);
});

test("an order whose outcome is unknown is never doubled by a new draft", async () => {
  const desk = createDesk();
  const submit = desk.broker.submitBracket.bind(desk.broker);
  desk.broker.submitBracket = async (request) => {
    await submit(request); // the broker takes it, the answer is lost
    throw new BrokerUnavailable("timeout");
  };
  const restore = breakMethod(desk.broker, "findByClientId");
  const first = await desk.send();
  desk.broker.submitBracket = submit;
  assert.deepEqual([first.status, desk.order(first).broker_order_id], ["submitting", null]);

  const blind = await desk.send(OTHER);
  assert.equal(blind.status, "deferred");
  assert.match(blind.reasons.join(), /unknown/);
  assert.deepEqual([desk.status(first), desk.broker.orders.size], ["submitting", 1]);

  restore();
  const second = await desk.send(OTHER);
  assert.equal(second.status, "submitted");
  assert.equal(desk.broker.cancelled_orders.length, 1);
  assert.equal(desk.status(first), "superseded");
});

test("an order already sent cannot be rejected", async () => {
  const desk = createDesk();
  const sent = await desk.send();
  assert.match((await rejectOrder(desk.flow, sent.order_id!)).reasons[0]!, /not pending approval/);
  assert.deepEqual([desk.status(sent), desk.inbox("order_rejected").length], ["submitted", 0]);
});
