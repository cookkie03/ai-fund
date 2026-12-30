import assert from "node:assert/strict";
import { test } from "node:test";
import { brokerOrders, order, orders, trades } from "../../../src/runtime/reads/orders.ts";
import {
  allocation, attribution, equityHistory, performance, portfolio, portfolioSummary, positions, riskGateRules,
  riskLimits,
} from "../../../src/runtime/reads/portfolio.ts";
import { Decimal } from "../../../src/decimal.ts";
import { FakeBroker } from "../../brokers/fake-broker.ts";
import { insert, openTrade, snapshot, testRuntime } from "./fixtures.ts";

test("positions join the open trades with the snapshot prices", () => {
  const runtime = testRuntime();
  insert(runtime.db, "securities", { symbol: "AAPL", name: "Apple", sector: "Technology", industry: "" });
  openTrade(runtime.db);
  snapshot(runtime.db, "2026-06-09T20:00:00Z", 9900);
  snapshot(runtime.db);

  const [position] = positions(runtime);
  assert.deepEqual(
    [position!.current_price, position!.unrealized_pnl, position!.stop_price, position!.target_price,
      position!.open_risk, position!.sector, position!.days_held],
    [120, 200, 90, 130, 300, "Technology", 9],
  );
  const summary = portfolioSummary(runtime);
  assert.deepEqual(
    [summary.invested, summary.day_change, summary.positions_count, summary.snapshot_age_s, summary.halted],
    [1200, 100, 1, 60, false],
  );
  assert.deepEqual(allocation(runtime).by_sector.map((row) => [row.sector, row.weight]), [["Technology", 0.12]]);
  const usage = Object.fromEntries(riskLimits(runtime).usage.map((row) => [row.limit, row]));
  assert.equal(usage.min_cash_reserve_fraction!.detail, "Cash 8800.00 on equity 10000.00");
  assert.equal(usage.min_risk_reward_ratio!.current, 3);
});

test("an empty account has no portfolio, no age and no limit in breach", () => {
  const runtime = testRuntime();
  assert.equal(portfolio(runtime), null);
  assert.equal(portfolioSummary(runtime).snapshot_age_s, null);
  assert.deepEqual(positions(runtime), []);
  assert.ok(riskLimits(runtime).usage.every((row) => row.status !== "breach" || row.limit === "min_cash_reserve_fraction"));
  assert.ok(riskGateRules(runtime).rules.length > 0);
});

test("equity history, performance and attribution", () => {
  const runtime = testRuntime();
  snapshot(runtime.db, "2026-06-08T20:00:00Z", 10_000, []);
  snapshot(runtime.db, "2026-06-09T20:00:00Z", 9000, []);
  openTrade(runtime.db, { closed_ts: "2026-06-09T18:00:00Z", exit_price: 110, realized_pnl: 100, closed_qty: 10 });

  assert.deepEqual(equityHistory(runtime).map((row) => row.drawdown_fraction.toFixed(2)), ["0.00", "-0.10"]);
  const month = performance(runtime, { benchmark: null });
  assert.deepEqual([month.period, month.realized_pnl], ["1M", 100]);
  assert.deepEqual(attribution(runtime).by_agent, [
    { agent: "ticker:AAPL", pnl: 100, contribution_fraction: 0.01, trades: 1 },
  ]);
  assert.throws(() => performance(runtime, { period: "ZZ" }), /Unknown period/);
});

test("orders and trades carry the figures of their draft", () => {
  const runtime = testRuntime();
  const trade = openTrade(runtime.db, { closed_ts: "2026-06-02T14:00:00Z", exit_price: 90 });
  insert(runtime.db, "order_events", { order_id: 1, ts: "2026-06-01T14:00:00Z", event: "filled", detail_json: "" });

  const [listed] = orders(runtime, { status: "filled", ticker: "aapl" });
  assert.deepEqual([listed!.qty, listed!.limit_price, listed!.stop_loss, listed!.events], [10, 100, 90, []]);
  assert.equal(order(runtime, { id: 1 })!.events.length, 1);
  assert.equal(order(runtime, { id: 99 }), null);
  const [closed] = trades(runtime, { status: "closed" });
  assert.deepEqual([closed!.id, closed!.pnl, closed!.r_multiple, closed!.duration_s, closed!.qty_remaining],
    [trade, -100, -1, 86_400, null]);
});

test("broker orders are flattened and marked when the office placed them", async () => {
  const broker = new FakeBroker();
  const leg = { id: "leg", client_order_id: "x", legs: [], limit_price: new Decimal("130.5"), quantity: null, filled_quantity: null, stop_price: null, average_fill_price: null };
  broker.history = [{ id: "parent", client_order_id: "ours", legs: [leg], quantity: null, filled_quantity: null, limit_price: null, stop_price: null,
    average_fill_price: null } as never];
  const runtime = testRuntime({ broker });
  openTrade(runtime.db);
  runtime.db.run("UPDATE orders SET client_order_id = 'ours'");

  const rows = (await brokerOrders(runtime)) as any[];
  assert.deepEqual(rows.map((row) => [row.id, row.parent_id, row.ours]), [["parent", null, true], ["leg", "parent", false]]);
  assert.equal(rows[1].limit_price, 130.5);
  assert.deepEqual(await brokerOrders(testRuntime({ broker: null })), []);
});

test("a broker that fails is an error, not an empty history", async () => {
  const broker = new FakeBroker();
  broker.getOrders = async () => {
    throw new Error("broker down");
  };
  await assert.rejects(() => brokerOrders(testRuntime({ broker })), /broker down/);
});
