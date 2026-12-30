/** Bracket rules: what is sent, which leg is changed and how moved legs are followed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { BrokerRejected, BrokerUnavailable } from "../../src/brokers/types.ts";
import type { CloseRequest } from "../../src/brokers/types.ts";
import { dec } from "../../src/decimal.ts";
import { alpacaOrder, fakeAlpaca } from "./fake-alpaca.ts";
import type { Answer, Request } from "./fake-alpaca.ts";

/** The target and stop orders of a test bracket. */
const bracketLegs = () => [
  alpacaOrder({ id: "tp-leg", limit_price: "170" }),
  alpacaOrder({ id: "sl-leg", type: "stop", order_type: "stop", status: "held", stop_price: "140" }),
];

/** A broker holding these orders; a PATCH replaces the order with a new one, as Alpaca does. */
async function book(t: TestContext, orders: Record<string, any>, refuse?: (r: Request) => Answer) {
  for (const parent of Object.values(orders)) for (const leg of parent.legs ?? []) orders[leg.id] ??= leg;
  return fakeAlpaca(t, (request) => {
    const refused = refuse?.(request);
    if (refused) return refused;
    const id = request.path.split("/")[3] ?? "";
    if (request.method === "POST") return [200, { id: request.body.order_class === "oco" ? "oco-1" : "new-1" }];
    if (request.method === "DELETE") {
      if (orders[id]) orders[id].status = "canceled";
      return [204];
    }
    const found = orders[id];
    if (!found) return [404, { message: "order not found" }];
    if (request.method === "GET") return [200, found];
    const moved = `${id}-moved`;
    found.replaced_by = moved;
    orders[moved] = { ...found, id: moved, replaced_by: null, legs: null, ...request.body };
    return [200, orders[moved]];
  });
}

/** A broker answer holding a parent order with its two legs. */
const bracket = (changes = {}) => ({
  parent: alpacaOrder({ id: "parent", side: "buy", order_class: "bracket", legs: bracketLegs(), ...changes }),
});

/** The requests that changed an order. */
const patched = (requests: Request[]) => requests.filter((r) => r.method === "PATCH");

test("the entry bracket stays valid until cancelled and sends exact prices", async (t) => {
  const { broker, requests } = await book(t, {});
  const id = await broker.submitBracket({
    client_order_id: "c-1", symbol: "AAPL", side: "buy", qty: dec(10), limit_price: dec("150.25"),
    take_profit: dec("170"), stop_loss: dec("140.5"),
  });
  assert.equal(id, "new-1");
  assert.deepEqual(requests[0]?.body, {
    symbol: "AAPL", qty: "10", side: "buy", type: "limit", time_in_force: "gtc", limit_price: "150.25",
    order_class: "bracket", take_profit: { limit_price: "170" }, stop_loss: { stop_price: "140.5" },
    client_order_id: "c-1",
  });
});

test("an unreadable answer to a submit leaves the outcome unknown", async (t) => {
  const { broker } = await fakeAlpaca(t, () => [200, {}]);
  await assert.rejects(broker.submitBracket({
    client_order_id: "c-1", symbol: "AAPL", side: "buy", qty: dec(1), limit_price: dec(2),
    take_profit: dec(3), stop_loss: dec(1),
  }), BrokerUnavailable);
});

test("moving the stop and the target changes their legs, never the entry", async (t) => {
  const { broker, requests } = await book(t, bracket());
  await broker.moveStop("parent", dec("320.42"));
  assert.equal(await broker.moveTakeProfit("parent", dec("394.36")), "tp-leg-moved");
  assert.deepEqual(patched(requests).map((r) => [r.path, r.body]), [
    ["/v2/orders/sl-leg", { stop_price: "320.42" }],
    ["/v2/orders/tp-leg", { limit_price: "394.36" }],
  ]);
});

test("after a partial close the take profit is the OCO order itself", async (t) => {
  const orders = { parent: alpacaOrder({ id: "parent", order_class: "oco", legs: bracketLegs().slice(1) }) };
  const { broker, requests } = await book(t, orders);
  await broker.moveTakeProfit("parent", dec("390"));
  await broker.moveStop("parent", dec("320"));
  assert.deepEqual(patched(requests).map((r) => r.path), ["/v2/orders/parent", "/v2/orders/sl-leg"]);
});

test("a leg already moved is followed to its live order", async (t) => {
  const legs = bracketLegs();
  Object.assign(legs[0]!, { replaced_by: "tp-leg-2", status: "replaced" });
  const orders = { ...bracket({ legs }), "tp-leg-2": alpacaOrder({ id: "tp-leg-2" }) };
  const { broker, requests } = await book(t, orders);
  await broker.moveTakeProfit("parent", dec("390"));
  assert.equal(patched(requests)[0]?.path, "/v2/orders/tp-leg-2");
});

test("a stop moved many times costs one read each time", async (t) => {
  const { broker, requests } = await book(t, bracket());
  for (let price = 0; price < 5; price++) await broker.moveStop("parent", dec(100 + price));
  assert.equal((await broker.liveStopQuantity("parent")).toString(), "10");
  assert.equal(requests.filter((r) => r.method === "GET").length, 6);
});

for (const [status, protectedShares] of [["held", "10"], ["new", "10"], ["filled", "10"], ["expired", "0"],
  ["canceled", "0"], ["rejected", "0"]] as const) {
  test(`a ${status} stop protects ${protectedShares} shares`, async (t) => {
    const legs = bracketLegs();
    Object.assign(legs[1]!, { status });
    const { broker } = await book(t, bracket({ legs }));
    assert.equal((await broker.liveStopQuantity("parent")).toString(), protectedShares);
  });
}

test("a bracket without a stop protects nothing and cannot be moved", async (t) => {
  const { broker } = await book(t, bracket({ legs: [] }));
  assert.equal((await broker.liveStopQuantity("parent")).toString(), "0");
  await assert.rejects(broker.moveStop("parent", dec(1)), /leg stop not found/);
});

/** A test request to close a position. */
const close = (changes: Partial<CloseRequest> = {}): CloseRequest => ({
  client_order_id: "c-exit", symbol: "AAPL", qty: dec(4), order_type: "market", limit_price: null,
  bracket_order_id: "parent", residual_qty: dec(6), residual_stop: dec("140"), residual_target: dec("170"),
  ...changes,
});

test("a partial close cancels both legs, sells and protects the rest with an OCO", async (t) => {
  const { broker, requests } = await book(t, bracket());
  const result = await broker.closePosition(close());
  assert.equal(result.broker_order_id, "new-1");
  assert.equal(result.residual_order_id, "oco-1");
  assert.equal(result.status, "submitted");
  const writes = requests.filter((r) => r.method !== "GET");
  assert.deepEqual(writes.map((r) => [r.method, r.path]), [
    ["DELETE", "/v2/orders/sl-leg"], ["DELETE", "/v2/orders/tp-leg"], ["POST", "/v2/orders"], ["POST", "/v2/orders"],
  ]);
  assert.deepEqual(writes[2]?.body, {
    symbol: "AAPL", side: "sell", qty: "4", time_in_force: "day", type: "market", client_order_id: "c-exit",
  });
  assert.deepEqual(writes[3]?.body, {
    symbol: "AAPL", side: "sell", qty: "6", type: "limit", time_in_force: "gtc", order_class: "oco",
    limit_price: "170", take_profit: { limit_price: "170" }, stop_loss: { stop_price: "140" },
    client_order_id: "c-exit-res",
  });
});

test("a full limit close sends one DAY limit order and no OCO", async (t) => {
  const { broker, requests } = await book(t, {});
  const result = await broker.closePosition(close({
    order_type: "limit", limit_price: dec("155.5"), bracket_order_id: null, residual_qty: dec(0),
  }));
  assert.equal(result.residual_order_id, null);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.body.limit_price, "155.5");
  assert.equal(requests[0]?.body.time_in_force, "day");
});

test("a refused sale gives all the shares their stop and target back", async (t) => {
  const { broker, requests } = await book(t, bracket(), (r) =>
    r.method === "POST" && !r.body.order_class ? [403, { message: "insufficient qty available" }] : undefined);
  const result = await broker.closePosition(close());
  assert.deepEqual([result.status, result.broker_order_id, result.residual_order_id], ["rejected", null, "oco-1"]);
  assert.match(result.reason!, /insufficient qty/);
  const oco = requests.at(-1)!.body;
  assert.deepEqual([oco.qty, oco.stop_loss.stop_price, oco.limit_price], ["10", "140", "170"]);
});

test("a sale with an unknown outcome is not followed by a new protection", async (t) => {
  const { broker, requests } = await book(t, bracket(), (r) => (r.method === "POST" ? [503] : undefined));
  await assert.rejects(broker.closePosition(close()), BrokerUnavailable);
  assert.ok(requests.every((r) => !r.body?.order_class));
});

test("nothing is sold when the stop was executed first", async (t) => {
  const legs = bracketLegs();
  Object.assign(legs[1]!, { status: "filled" });
  const { broker, requests } = await book(t, bracket({ legs }), (r) => (r.method === "DELETE" ? [422] : undefined));
  assert.equal((await broker.closePosition(close())).status, "rejected");
  assert.equal(requests.filter((r) => r.method === "POST").length, 0);
});

for (const status of [404, 422]) {
  test(`the exit goes out when a leg answers ${status} to the cancel`, async (t) => {
    const { broker } = await book(t, bracket(), (r) => (r.method === "DELETE" ? [status] : undefined));
    assert.equal((await broker.closePosition(close())).broker_order_id, "new-1");
  });
}

for (const [status, type] of [[403, BrokerRejected], [503, BrokerUnavailable]] as const) {
  test(`no exit is sent while a leg may still be live (${status})`, async (t) => {
    const { broker, requests } = await book(t, bracket(), (r) => (r.method === "DELETE" ? [status] : undefined));
    await assert.rejects(broker.closePosition(close()), type);
    assert.equal(requests.filter((r) => r.method === "POST").length, 0);
  });
}

test("live exits add up the working sells once, with the lowest stop and target", async (t) => {
  /** A test stop order. */
  const stop = (id: string, price: string, changes = {}) =>
    alpacaOrder({ id, type: "stop", stop_price: price, ...changes });
  const nested = stop("s-1", "140", { filled_qty: "4" });
  const { broker } = await fakeAlpaca(t, () => [200, [
    alpacaOrder({ id: "t-1", limit_price: "180", legs: [nested] }),
    nested,
    stop("s-2", "135", { qty: "5", symbol: "aapl" }),
    alpacaOrder({ id: "t-2", limit_price: "170" }),
    stop("s-3", "1", { status: "canceled" }),
    stop("s-4", "1", { side: "buy" }),
  ]]);
  const exits = await broker.liveExits();
  const apple = exits.get("AAPL");
  assert.equal(exits.size, 1);
  assert.deepEqual(
    [apple?.stop_quantity.toString(), apple?.stop?.toString(), apple?.target?.toString()],
    ["11", "135", "170"],
  );
});

test("finished sells keep only executed sells and name the stop and the target", async (t) => {
  const sold = { status: "filled", filled_qty: "10", filled_avg_price: "12.5", filled_at: "2026-12-01T15:00:00Z" };
  const { broker } = await fakeAlpaca(t, () => [200, [
    alpacaOrder(sold),
    alpacaOrder({ ...sold, stop_price: "11" }),
    alpacaOrder({ ...sold, order_class: "oco" }),
    alpacaOrder({ ...sold, filled_qty: "0" }),
    alpacaOrder({ ...sold, filled_at: null }),
    alpacaOrder({ ...sold, side: "buy" }),
  ]]);
  const sales = await broker.finishedSells("AAPL");
  assert.deepEqual(sales.map((s) => s.kind), ["other", "stop", "target"]);
  assert.equal(sales[0]?.price.toString(), "12.5");
  assert.equal(sales[0]?.filled_at, "2026-12-01T15:00:00Z");
});
