import assert from "node:assert/strict";
import { test } from "node:test";
import { BrokerRejected } from "../../src/brokers/types.ts";
import { dec } from "../../src/decimal.ts";
import { FakeBroker } from "./fake-broker.ts";

const request = {
  client_order_id: "c-1", symbol: "AAPL", side: "buy" as const, qty: dec(10), limit_price: dec(150),
  take_profit: dec(170), stop_loss: dec(140),
};

test("the fake is idempotent by client id and protects what it filled", async () => {
  const broker = new FakeBroker();
  const id = await broker.submitBracket(request);
  assert.equal(await broker.submitBracket(request), id);
  assert.equal((await broker.getOpenOrders("AAPL")).length, 1);
  assert.equal((await broker.liveStopQuantity(id)).toString(), "0");
  broker.fillOrder(id);
  assert.equal((await broker.liveStopQuantity(id)).toString(), "10");
  assert.equal((await broker.findByClientId("c-1"))?.average_fill_price?.toString(), "150");
});

test("the fake refuses fractions of a cent like Alpaca", async () => {
  const broker = new FakeBroker();
  await assert.rejects(broker.submitBracket({ ...request, stop_loss: dec("140.001") }), BrokerRejected);
});

test("the fake closes part of a position and protects the rest", async () => {
  const broker = new FakeBroker();
  const id = await broker.submitBracket(request);
  broker.fillOrder(id);
  const leg = await broker.moveTakeProfit(id, dec(175));
  broker.market_prices.set("AAPL", dec(160));
  const result = await broker.closePosition({
    client_order_id: "c-2", symbol: "AAPL", qty: dec(4), order_type: "market", limit_price: null,
    bracket_order_id: id, residual_qty: dec(6), residual_stop: dec(140), residual_target: dec(175),
  });
  assert.equal(result.fill_price?.toString(), "160");
  assert.equal((await broker.getOrder(leg))?.status, "cancelled");
  assert.equal((await broker.liveStopQuantity(result.residual_order_id!)).toString(), "6");
});
