import assert from "node:assert/strict";
import { test } from "node:test";
import { alpacaBroker, alpacaCredentials } from "../../src/brokers/alpaca.ts";
import { BrokerRejected, BrokerUnavailable } from "../../src/brokers/types.ts";
import type { Broker } from "../../src/brokers/types.ts";
import { dec } from "../../src/decimal.ts";
import { alpacaOrder, fakeAlpaca } from "./fake-alpaca.ts";

test("the account is three amounts, with no account number", async (t) => {
  const { broker, requests } = await fakeAlpaca(t, () => [200, {
    id: "secret-id", account_number: "PA123", cash: "1234.56", equity: "2234.56", buying_power: "8000.00",
  }]);
  assert.deepEqual(await broker.getAccount(), { equity: 2234.56, cash: 1234.56, buying_power: 8000 });
  assert.equal(requests[0]?.path, "/v2/account");
  assert.equal(requests[0]?.key, "test-key/test-secret");
});

test("positions keep short quantities and compute what the broker leaves out", async (t) => {
  const { broker } = await fakeAlpaca(t, () => [200, [
    { symbol: "aapl", qty: "156", avg_entry_price: "330.00", current_price: "347.07", market_value: null,
      unrealized_pl: "2650.92" },
    { symbol: "MSFT", qty: "-2.5", avg_entry_price: "210.125", current_price: null, market_value: null,
      unrealized_pl: null },
  ]]);
  assert.deepEqual(await broker.getPositions(), [
    { symbol: "AAPL", qty: 156, market_value: 347.07 * 156, cost_basis: 330 * 156, avg_entry_price: 330,
      current_price: 347.07, unrealized_pl: 2650.92 },
    { symbol: "MSFT", qty: -2.5, market_value: 0, cost_basis: 210.125 * -2.5, avg_entry_price: 210.125,
      current_price: null, unrealized_pl: null },
  ]);
});

test("orders keep partial fills, nested legs and UTC times", async (t) => {
  const stop = alpacaOrder({ id: "o-2", type: "stop", status: "held", stop_price: "195.00" });
  const { broker, requests } = await fakeAlpaca(t, () => [200, [alpacaOrder({
    status: "partially_filled", filled_qty: "3", limit_price: "201.10", filled_avg_price: "201.05",
    submitted_at: "2026-10-30T10:00:00.123456789-04:00", legs: [stop],
  })]]);
  const [order] = await broker.getOrders({ status: "all", limit: 20 });
  assert.equal(order?.filled_quantity.toString(), "3");
  assert.equal(order?.average_fill_price?.toString(), "201.05");
  assert.equal(order?.submitted_at, "2026-10-30T14:00:00.123000Z");
  assert.equal(order?.legs[0]?.stop_price?.toString(), "195");
  assert.equal(order?.legs[0]?.limit_price, null);
  assert.deepEqual(requests[0]?.query, { status: "all", limit: "20", nested: "true", direction: "desc" });
});

test("order reads ask for the documented filters", async (t) => {
  const { broker, requests } = await fakeAlpaca(t, () => [200, []]);
  assert.deepEqual(await broker.getOrders(), []);
  await broker.getOpenOrders("AAPL");
  await broker.getOpenOrders();
  await broker.liveExits();
  await broker.finishedSells("AAPL");
  assert.deepEqual(requests.map((r) => r.query), [
    { status: "open", limit: "100", nested: "true", direction: "desc" },
    { status: "open", limit: "500", symbols: "AAPL" },
    { status: "open", limit: "500" },
    { status: "open", nested: "true", limit: "500" },
    { status: "closed", symbols: "AAPL", side: "sell", limit: "500" },
  ]);
});

test("an invalid order query never reaches the broker", async (t) => {
  const { broker, requests } = await fakeAlpaca(t, () => [200, []]);
  for (const query of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, { status: "filled" as "open" }]) {
    await assert.rejects(broker.getOrders(query));
  }
  assert.equal(requests.length, 0);
});

const failures = [
  { status: 401, type: BrokerRejected, attempts: 1 },
  { status: 403, type: BrokerRejected, attempts: 1 },
  { status: 422, type: BrokerRejected, attempts: 1 },
  { status: 408, type: BrokerUnavailable, attempts: 1 },
  { status: 409, type: BrokerUnavailable, attempts: 1 },
  { status: 429, type: BrokerUnavailable, attempts: 2 },
  { status: 500, type: BrokerUnavailable, attempts: 2 },
  { status: 503, type: BrokerUnavailable, attempts: 2 },
];

for (const { status, type, attempts } of failures) {
  test(`HTTP ${status} is ${type.name}, never an empty answer`, async (t) => {
    const { broker, requests } = await fakeAlpaca(t, () => [status, { code: 12345, message: "broker detail" }]);
    const reads = [
      () => broker.getPositions(), () => broker.getOpenOrders("AAPL"), () => broker.getOrder("b-1"),
      () => broker.findByClientId("c-1"), () => broker.liveStopQuantity("b-1"), () => broker.liveExits(),
      () => broker.finishedSells("AAPL"), () => broker.isMarketOpen(),
    ];
    for (const attempt of reads) {
      requests.length = 0;
      await assert.rejects(attempt, (error) => {
        assert.ok(error instanceof type);
        assert.equal(error.status, status);
        assert.equal(error.code, "12345");
        return true;
      });
      assert.equal(requests.length, attempts);
    }
  });
}

test("order lookups are null only when the broker answers 404", async (t) => {
  const { broker, requests } = await fakeAlpaca(t, () => [404, { message: "order not found" }]);
  assert.equal(await broker.getOrder("b-1"), null);
  assert.equal(await broker.findByClientId("c-1"), null);
  assert.equal(requests[0]?.path, "/v2/orders/b-1");
  assert.deepEqual(requests[0]?.query, { nested: "true" });
  assert.equal(requests[1]?.path, "/v2/orders:by_client_order_id");
  assert.deepEqual(requests[1]?.query, { client_order_id: "c-1" });
});

const unreadable = [
  { name: "invalid JSON", body: "<html>" },
  { name: "a missing field", body: [{ symbol: "AAPL" }] },
  { name: "a non-finite amount", body: [{ symbol: "AAPL", qty: "1", avg_entry_price: "NaN" }] },
  { name: "an empty body", body: "" },
];

for (const { name, body } of unreadable) {
  test(`${name} is BrokerUnavailable`, async (t) => {
    const { broker } = await fakeAlpaca(t, () => [200, body]);
    await assert.rejects(broker.getPositions(), BrokerUnavailable);
  });
}

test("a silent broker times out, and the error names neither address nor keys", async (t) => {
  const { broker, url } = await fakeAlpaca(t, () => undefined, 50);
  await assert.rejects(broker.getAccount(), (error) => {
    assert.ok(error instanceof BrokerUnavailable);
    assert.equal(error.message, "Broker unreachable (TimeoutError)");
    assert.doesNotMatch(`${error.stack}`, new RegExp(`${url}|test-secret`));
    return true;
  });
});

test("a redirect is not followed: it would carry the keys elsewhere", async (t) => {
  const { broker } = await fakeAlpaca(t, () => [302]);
  await assert.rejects(broker.getAccount(), BrokerUnavailable);
});

const writes: { name: string; run: (broker: Broker) => Promise<unknown> }[] = [
  { name: "submit", run: (b) => b.submitBracket({
    client_order_id: "c-1", symbol: "AAPL", side: "buy", qty: dec(10), limit_price: dec(150),
    take_profit: dec(170), stop_loss: dec(140),
  }) },
  { name: "cancel", run: (b) => b.cancel("b-1") },
];

for (const { name, run } of writes) {
  test(`${name} is sent once and never retried`, async (t) => {
    const { broker, requests } = await fakeAlpaca(t, () => [503]);
    await assert.rejects(run(broker), BrokerUnavailable);
    assert.equal(requests.length, 1);
  });
}

test("an empty order id cannot become a cancel of every order", async (t) => {
  const { broker, requests } = await fakeAlpaca(t, () => [204]);
  for (const id of ["", "..", "a/b", "a?x"]) await assert.rejects(broker.cancel(id), /Invalid broker order id/);
  assert.equal(requests.length, 0);
  await broker.cancel("61e69015-8549-4bfd-b9c3-01e75843f47d");
  assert.equal(requests[0]?.method, "DELETE");
});

test("the market clock is read, not guessed", async (t) => {
  const { broker, requests } = await fakeAlpaca(t, () => [200, { is_open: false }]);
  assert.equal(await broker.isMarketOpen(), false);
  assert.equal(requests[0]?.path, "/v2/clock");
});

test("credentials and endpoint are required, and errors do not repeat them", () => {
  const good = { apiKey: "key", secretKey: "secret", tradingUrl: "https://paper-api.alpaca.markets" };
  const bad = [
    { apiKey: "" }, { secretKey: "" }, { secretKey: "se\ncret" }, { tradingUrl: "" },
    { tradingUrl: "paper-api.alpaca.markets" },
  ];
  for (const change of bad) {
    assert.throws(() => alpacaBroker({ ...good, ...change }), (error: Error) => !error.message.includes("cret\n"));
  }
  assert.deepEqual(alpacaCredentials({ APCA_API_KEY_ID: " k ", ALPACA_SECRET_KEY: "s" }), {
    apiKey: "k", secretKey: "s", tradingUrl: "",
  });
});
