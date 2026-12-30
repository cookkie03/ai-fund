/** Exits asked by the user: close all or part of a position, change stop and target. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { dec } from "../../src/decimal.ts";
import { applyUpdate, changeExitLevels, closeTradePosition, haltTrading } from "../../src/execution/order-flow.ts";
import type { RiskContext } from "../../src/execution/order-types.ts";
import { previewClose, previewLevels, type CloseInput, type LevelsInput } from "../../src/execution/position-exits.ts";
import { recordEntryFill } from "../../src/execution/trade-manager.ts";
import { insertOrder, updateTradeLevels } from "../../src/storage/office/orders.ts";
import { context, createDesk, draftOf, position } from "./desk.ts";

/** A portfolio that already holds AAPL. */
const portfolio = () => context({ positions: new Map([["AAPL", dec(10500)]]) });

/** 100 AAPL bought at 100, stop 95, target 120; the price is now 105. */
async function seeded() {
  const desk = createDesk();
  const draft = draftOf({ entry: "100", stop: "95", take_profit: "120", quantity: "100", atr: "3" });
  const orderId = insertOrder(desk.db, {
    ticker: "AAPL", side: "buy", draft: draft.text, draftHash: "seed", approvalStatus: "approved",
    clientOrderId: "seed", status: "submitted",
  });
  const brokerId = await desk.broker.submitBracket({
    client_order_id: "seed", symbol: "AAPL", side: "buy", qty: dec(100), limit_price: dec(100),
    take_profit: dec(120), stop_loss: dec(95),
  });
  desk.db.run("UPDATE orders SET broker_order_id = ? WHERE id = ?", brokerId, orderId);
  desk.broker.fillOrder(brokerId);
  recordEntryFill(desk.flow.trades, { orderId, fillPrice: 100, qty: 100 });
  desk.broker.market_prices.set("AAPL", dec(105));
  desk.broker.positions = [position("AAPL", 100)];

  /** The latest trade of the desk. */
  const trade = () => desk.lastTrade();
  /** The input of a position close. */
  const input = (more: Partial<CloseInput> = {}): CloseInput =>
    ({ qty: null, orderType: "market", limitPrice: null, price: dec(105), context: portfolio(), ...more });
  /** Closes part or all of the trade. */
  const close = (more: Partial<CloseInput> = {}) => closeTradePosition(desk.flow, trade(), input(more), "luca");
  /** The input of a change of stop and target. */
  const levels = (stop: string | null, target: string | null = null, ctx: RiskContext = portfolio()): LevelsInput =>
    ({ stop: stop === null ? null : dec(stop), target: target === null ? null : dec(target), price: dec(105), context: ctx });
  /** Changes the stop and target of the trade. */
  const modify = (stop: string | null, target: string | null = null, ctx?: RiskContext) =>
    changeExitLevels(desk.flow, trade(), levels(stop, target, ctx), "luca");
  return { desk, orderId, brokerId, trade, input, close, levels, modify };
}

test("a total close sells, closes the trade and publishes the events", async () => {
  const { desk, trade, close } = await seeded();

  const result = await close();

  assert.ok(result.ok, result.reasons.join());
  const order = result.data.order as { status: string; side: string; client_order_id: string };
  assert.deepEqual([order.status, order.side], ["filled", "sell"]);
  assert.match(order.client_order_id, /^close-aapl-[0-9a-f]{8}-[0-9a-f]{6}$/);
  assert.deepEqual([trade().exit_reason, trade().realized_pnl], ["pm_sell", 500]);
  assert.notEqual(trade().closed_ts, null);
  const types = desk.published().map((event) => event.type);
  for (const type of ["order.created", "order.status_changed", "trade.closed", "position.changed"]) {
    assert.ok(types.includes(type), type);
  }
  assert.equal(desk.published().find((event) => event.type === "order.created")!.actor, "luca");
});

test("a partial close reduces and keeps the rest protected; the stream echo is not applied twice", async () => {
  const { desk, orderId, trade, close } = await seeded();

  const result = await close({ qty: dec(40) });

  assert.ok(result.ok, result.reasons.join());
  assert.deepEqual([trade().closed_ts, trade().closed_qty, trade().realized_pnl], [null, 40, 200]);
  const residual = desk.broker.orders.get(desk.order(orderId).broker_order_id!)!;
  assert.deepEqual([String(residual.quantity), String(residual.stop_loss)], ["60", "95"]);
  const order = result.data.order as { client_order_id: string; broker_order_id: string };
  await applyUpdate(desk.flow, {
    event: "fill", price: dec(105), qty: dec(40), timestamp: "2026-11-22T11:00:00Z",
    order: { id: order.broker_order_id, client_order_id: order.client_order_id, symbol: "AAPL", side: "sell" },
  });
  assert.equal(trade().closed_qty, 40);

  const tooMuch = await close({ qty: dec(61) });
  assert.equal(tooMuch.ok, false);
  assert.ok(tooMuch.reasons.length);
});

test("two closes of the whole position at once sell once", async () => {
  const { desk, close } = await seeded();
  const [first, second] = await Promise.all([close(), close()]);
  assert.deepEqual([first.ok, second.ok, desk.broker.closed_positions.length], [true, false, 1]);
});

test("a close is blocked while halted", async () => {
  const { desk, trade, close } = await seeded();
  await haltTrading(desk.flow, false);
  const result = await close();
  assert.match(result.reasons[0]!, /halted/);
  assert.deepEqual([trade().closed_ts, desk.broker.closed_positions.length], [null, 0]);
});

test("the preview of a close writes nothing", async () => {
  const { desk, trade, input } = await seeded();
  const before = desk.published().length;
  const preview = previewClose(desk.flow, trade(), input({ qty: dec(40) }));
  assert.deepEqual(
    [preview.qty, preview.estimated_value, preview.estimated_realized_pnl, preview.risk_gate.allowed], [40, 4200, 200, true],
  );
  assert.equal(previewClose(desk.flow, trade(), input({ qty: dec(0) })).risk_gate.allowed, false);
  assert.equal(desk.published().length, before);
  assert.equal(desk.db.all("SELECT * FROM orders WHERE side = 'sell'").length, 0);
});

test("a close the broker fails is recorded and publishes no trade event", async () => {
  const { desk, trade, close } = await seeded();
  desk.broker.market_prices.clear();
  const before = desk.published().length;

  const result = await close();

  assert.equal(result.ok, false);
  assert.match(result.reasons[0]!, /^Broker error: /);
  const orderId = result.data.order_id as number;
  assert.equal(desk.order(orderId).status, "submitting");
  assert.ok(desk.eventNames(orderId).includes("broker_error"));
  assert.deepEqual(desk.published().slice(before).map((event) => event.type), ["order.created"]);
  assert.equal(trade().closed_ts, null);
});

/** closePosition that cancels the bracket and then fails, with or without the sale reaching the broker. */
function failAfterCancel(desk: ReturnType<typeof createDesk>, brokerId: string, sold: boolean) {
  desk.broker.closePosition = async (request) => {
    await desk.broker.cancel(brokerId);
    if (sold) {
      const id = await desk.broker.submitBracket({
        client_order_id: request.client_order_id, symbol: "AAPL", side: "sell", qty: request.qty,
        limit_price: dec(105), take_profit: null as never, stop_loss: null as never,
      });
      desk.broker.fillOrder(id);
    }
    throw new Error("broker unreachable");
  };
}

test("legs cancelled and no sale: the next stop check reports the position without a stop", async () => {
  const { desk, brokerId, close } = await seeded();
  failAfterCancel(desk, brokerId, false);
  const result = await close();
  assert.deepEqual(desk.inbox("position_without_stop"), []); // nothing in the Inbox at once

  await desk.check();
  await desk.check();

  assert.equal(desk.order(result.data.order_id as number).status, "submitting");
  assert.equal(desk.inbox("position_without_stop").length, 1);
  assert.match(desk.inbox("position_without_stop")[0]!, /100 shares of AAPL/);
});

test("sale done and new protection failed: the sync records the sale and reports the rest", async () => {
  const { desk, brokerId, trade, close } = await seeded();
  failAfterCancel(desk, brokerId, true);
  const result = await close({ qty: dec(40) });

  await desk.check();

  assert.equal(desk.order(result.data.order_id as number).status, "filled");
  assert.equal(trade().closed_qty, 40);
  assert.match(desk.inbox("position_without_stop")[0]!, /60 shares of AAPL/);
});

test("tightening moves the broker first, then the trade", async () => {
  const { desk, trade, modify } = await seeded();

  const result = await modify("100", "125");

  assert.ok(result.ok, result.reasons.join());
  assert.deepEqual([trade().stop_price, trade().target_price], [100, 125]);
  assert.equal(String(desk.broker.modified_stops.at(-1)![1]), "100");
  const changed = desk.published().filter((event) => event.type === "position.changed").at(-1)!;
  assert.equal(changed.payload.change, "exit_levels");
  assert.equal(String(desk.flow.trades.trailingStates.get("AAPL")!.stop), "100");
});

test("widening beyond the risk limit is refused, within it allowed, while halted blocked", async () => {
  const { desk, trade, modify } = await seeded();
  const wider = portfolio();
  wider.limits.maxRiskPerTrade = dec("0.02");

  assert.equal((await modify("60")).ok, false);
  assert.equal((await modify("94")).ok, false);
  assert.ok((await modify("94", null, wider)).ok);
  assert.equal(trade().stop_price, 94);

  await haltTrading(desk.flow, false);
  const blocked = await modify("93", null, wider);
  assert.match(blocked.reasons[0]!, /halted/);
  assert.ok((await modify("99")).ok); // tightening stays allowed
  assert.equal(trade().stop_price, 99);
});

test("invalid levels are refused and a broker error records nothing", async () => {
  const { desk, trade, modify } = await seeded();
  assert.equal((await modify("110")).ok, false);
  assert.equal((await modify(null, "101")).ok, false);
  assert.equal((await modify(null, null)).ok, false);
  desk.broker.moveStop = async () => {
    throw new Error("network down");
  };
  assert.deepEqual((await modify("99")).reasons, ["Broker error: network down"]);
  assert.equal(trade().stop_price, 95);
});

test("the preview of a change reports the risk and writes nothing", async () => {
  const { desk, trade, levels } = await seeded();
  const before = desk.published().length;
  const preview = previewLevels(desk.flow, trade(), levels("60"));
  assert.deepEqual([preview.risk_gate.allowed, preview.open_risk, preview.widening_stop], [false, 4500, true]);
  assert.equal(desk.published().length, before);
  assert.equal(trade().stop_price, 95);
});

test("a partial close rounds a stop stored with many decimals", async () => {
  const { desk, orderId, trade, close } = await seeded();
  updateTradeLevels(desk.db, { tradeId: trade().id, stopPrice: 95.12345 });
  assert.ok((await close({ qty: dec(40) })).ok);
  assert.equal(String(desk.broker.orders.get(desk.order(orderId).broker_order_id!)!.stop_loss), "95.12");
});
