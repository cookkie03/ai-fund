/** Approval, rejection, halt, limits, closing and protecting a position, and the sync with the broker. */
import assert from "node:assert/strict";
import test from "node:test";

import { dec } from "../../../src/decimal.ts";
import { submitAcceptedOrder } from "../../../src/execution/order-flow.ts";
import { getOpenTrade } from "../../../src/execution/trade-manager.ts";
import { getOrder } from "../../../src/storage/office/orders.ts";
import { breakMethod, BUY, context as riskContext } from "../../execution/desk.ts";
import { commandDesk } from "./desk.ts";

/** A buy of AAPL waiting for the user's approval. */
async function pending() {
  const desk = commandDesk();
  desk.office.flow.approvalMode = "manual";
  const queued = await submitAcceptedOrder(desk.office.flow, {
    ticker: "AAPL", action: "BUY", draft: BUY, context: riskContext(),
  });
  return { ...desk, orderId: queued.order_id! };
}

test("approve_order sends a pending order once", async () => {
  const desk = await pending();
  const approve = { order_id: desk.orderId, confirm: true };
  const result = await desk.run("approve_order", approve);
  assert.deepEqual([result.ok, result.data.status], [true, "submitted"]);
  assert.equal((await desk.run("approve_order", approve)).ok, false);
  assert.equal(desk.broker.orders.size, 1);
  assert.equal(desk.types().filter((type) => type === "order.approved").length, 1);
});

test("approve_order runs the Risk Gate again on what the broker says now", async () => {
  const desk = await pending();
  desk.broker.account = { equity: 100000, cash: 100, buying_power: 100 };
  const result = await desk.run("approve_order", { order_id: desk.orderId, confirm: true });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join(), /cash reserve/);
  assert.equal(desk.broker.orders.size, 0);
  assert.equal(getOrder(desk.db, desk.orderId)!.approval_status, "rejected");
});

test("approve_order sends nothing when the account cannot be read", async () => {
  const desk = await pending();
  breakMethod(desk.broker, "getAccount");
  assert.equal((await desk.run("approve_order", { order_id: desk.orderId, confirm: true })).ok, false);
  assert.equal(desk.broker.orders.size, 0);
  assert.equal(getOrder(desk.db, desk.orderId)!.approval_status, "pending");
});

test("reject_order rejects once", async () => {
  const desk = await pending();
  const result = await desk.run("reject_order", { order_id: desk.orderId, reason: "No" });
  assert.deepEqual(result, {
    ok: true, data: { order_id: desk.orderId, status: "deferred", reasons: ["No"] }, reasons: [],
  });
  assert.equal(desk.types().filter((type) => type === "order.rejected").length, 1);
});

test("halt and resume change the halt once each", async () => {
  const desk = commandDesk();
  assert.deepEqual((await desk.run("halt", { confirm: true })).data, { halted: true, cancel_open: true });
  assert.deepEqual((await desk.run("resume", { confirm: true })).data, { halted: false });
  assert.equal(desk.types().filter((type) => type === "halt.changed").length, 2);
});

test("update_risk_limits saves a version or says why not", async () => {
  const desk = commandDesk();
  /** Runs update_risk_limits with a confirmed change. */
  const change = (limits: object) => desk.run("update_risk_limits", { limits, reason: "careful", confirm: true });
  const saved = await change({ max_position_fraction: 0.05 });
  assert.equal(saved.data.version, 1);
  const refused = await change({ max_risk_per_trade_fraction: 0.5 });
  assert.equal(refused.ok, false);
  assert.ok(refused.reasons.length);
  assert.equal(desk.count("risk_limits_versions"), 1);
});

test("close_position closes all or part, previews without selling, and needs a position", async () => {
  const desk = commandDesk();
  assert.deepEqual((await desk.run("close_position", { ticker: "aapl", confirm: true })).reasons,
    ["No open position on AAPL"]);
  await desk.buy();

  const preview = await desk.run("close_position", { ticker: "AAPL", qty: 4, dry_run: true, reason: "why" });
  assert.deepEqual([preview.ok, preview.data.dry_run, preview.data.qty_remaining_after], [true, true, 6]);
  assert.equal(desk.broker.closed_positions.length, 0);

  assert.equal((await desk.run("close_position", { ticker: "AAPL", qty: 4, confirm: true })).ok, true);
  assert.equal(getOpenTrade(desk.db, "AAPL")!.closed_qty, 4);
  assert.equal((await desk.run("close_position", { ticker: "AAPL", confirm: true })).ok, true);
  assert.equal(getOpenTrade(desk.db, "AAPL"), null);
});

test("close_position while halted sends nothing and the preview says so", async () => {
  const desk = commandDesk();
  await desk.buy();
  await desk.run("halt", { confirm: true });
  const preview = await desk.run("close_position", { ticker: "AAPL", dry_run: true });
  assert.deepEqual(preview.data.risk_gate, {
    allowed: false, reasons: ["System is halted: all order submissions blocked"],
  });
  assert.equal((await desk.run("close_position", { ticker: "AAPL", confirm: true })).ok, false);
  assert.equal(desk.broker.closed_positions.length, 0);
});

test("a limit price typed with more decimals is sent in cents", async () => {
  const desk = commandDesk();
  await desk.buy();
  const close = { ticker: "AAPL", order_type: "limit", limit_price: 160.004, dry_run: true };
  assert.equal((await desk.run("close_position", close)).data.limit_price, 160);
});

test("modify_exit tightens, refuses a wider stop beyond the risk, and only tightens while halted", async () => {
  const desk = commandDesk();
  await desk.buy();
  /** Runs a confirmed modify_exit on AAPL. */
  const modify = (levels: object) => desk.run("modify_exit", { ticker: "AAPL", confirm: true, ...levels });

  const preview = await desk.run("modify_exit", { ticker: "AAPL", stop_price: 145, dry_run: true });
  assert.equal(preview.data.tightening_stop, true);
  assert.equal(desk.broker.modified_stops.length, 0);
  assert.equal((await modify({ stop_price: 145.004 })).ok, true);
  assert.equal(String(desk.broker.modified_stops.at(-1)![1]), "145");
  assert.equal((await modify({ stop_price: 1 })).ok, false);
  assert.equal((await modify({ target_price: 100 })).ok, false);

  await desk.run("halt", { confirm: true, cancel_open: false });
  assert.equal((await modify({ stop_price: 146 })).ok, true);
  assert.match((await modify({ stop_price: 141 })).reasons.join(), /halted/);
});

test("reconcile_broker writes a snapshot only when the portfolio changed", async () => {
  const desk = commandDesk();
  await desk.buy();
  /** How many portfolio snapshots are stored. */
  const snapshots = () => desk.count("portfolio_snapshots");
  // The stop covers only part of the position, so it is not shown; the target is.
  desk.broker.hand_placed.set("AAPL", { stop_quantity: dec(4), stop: dec(140), target: dec(170) });
  desk.office.flow.stopsCheckedAt = null; // the clock is fixed: ask for a new look at the stops
  assert.equal((await desk.run("reconcile_broker")).data.portfolio_synced, true);
  const written = snapshots();
  assert.deepEqual((await desk.run("reconcile_broker")).data, { orders_synced: 0, portfolio_synced: false });
  assert.equal(snapshots(), written);
  const [position] = JSON.parse(desk.db.get("SELECT positions_json FROM portfolio_snapshots")!.positions_json as string);
  assert.deepEqual([position.stop_price, position.target_price], [null, 170]);
});

test("reconcile_broker keeps the old snapshot when the broker cannot be read", async () => {
  const desk = commandDesk();
  breakMethod(desk.broker, "getPositions");
  assert.equal((await desk.run("reconcile_broker")).ok, false);
  assert.equal(desk.count("portfolio_snapshots"), 0);
});
