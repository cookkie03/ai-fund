/** Capital actions: the model proposes, only the user's confirmation runs them, and only once. */
import assert from "node:assert/strict";
import test from "node:test";

import { expirePendingOrders, submitAcceptedOrder } from "../../src/execution/order-flow.ts";
import { isHalted } from "../../src/execution/system-halt.ts";
import { getOrder } from "../../src/storage/office/orders.ts";
import { BUY, context as riskContext } from "../execution/desk.ts";
import { bridgeDesk, proposing } from "./desk.ts";

const CLOSE = { ticker: "AAPL", qty: 5 };

/** A desk with 10 AAPL and a pending close of 5, proposed by the model. */
async function proposedClose() {
  const desk = bridgeDesk(proposing("close_position", CLOSE));
  await desk.buy();
  const id = await desk.say("Close half of AAPL");
  return { ...desk, id };
}

test("a proposed action is stored with its preview and changes nothing", async () => {
  const desk = await proposedClose();
  const action = desk.action();
  assert.deepEqual([action.status, action.command, action.payload], ["pending", "close_position", CLOSE]);
  assert.equal((action.preview as any).ok, true);
  assert.equal(desk.broker.closed_positions.length, 0);
  const last = desk.messages(desk.id).at(-1)!;
  assert.deepEqual([last.kind, last.action_id], ["action", 1]);
  assert.equal(desk.published("bridge.action").length, 1);
});

test("the model has no tool that decides, approves or resumes", async () => {
  const desk = await proposedClose();
  const names = desk.harness.calls[0]!.tools.map((tool) => tool.name);
  for (const forbidden of ["bridge_action_decide", "approve_order", "resume", "halt", "close_position"]) {
    assert.ok(!names.includes(forbidden), forbidden);
  }
  const propose = desk.harness.calls[0]!.tools.find((tool) => tool.name === "propose_action")!;
  assert.equal(propose.input.safeParse({ command: "bridge_action_decide", payload: {}, summary: "x" }).success, false);
  await assert.rejects(
    async () => propose.execute({ command: "approve_order", payload: { nope: 1 }, summary: "x" }),
    /Invalid payload for approve_order/,
  );
});

test("a confirmed action runs the stored payload once, also on two clicks", async () => {
  const desk = await proposedClose();
  const [first, second] = await Promise.all([desk.decide(1), desk.decide(1)]);
  assert.deepEqual([first.ok, first.data.status, second.ok], [true, "executed", false]);
  assert.deepEqual(desk.broker.closed_positions.map((close) => Number(close.qty)), [5]);
  assert.deepEqual([desk.action().status, desk.action().decided_by], ["executed", "cockpit"]);
  assert.ok(desk.messages(desk.id).some((m) => m.text === "Action 'Run close_position' executed successfully."));
  assert.equal(desk.messages(desk.id).at(-1)!.text, "Noted.");
  assert.equal((await desk.decide(1)).reasons[0], "Action 1 is not pending (status: 'executed')");
});

test("a confirmation without confirm: true is refused", async () => {
  const desk = await proposedClose();
  await assert.rejects(desk.execute("bridge_action_decide", { action_id: 1, decision: "confirm" }, "cockpit"));
  assert.equal(desk.action().status, "pending");
});

test("a dismissed action never runs", async () => {
  const desk = await proposedClose();
  const replies = desk.harness.calls.length;
  assert.equal((await desk.decide(1, "dismiss")).data.status, "dismissed");
  assert.equal((await desk.decide(1)).ok, false);
  assert.equal(desk.broker.closed_positions.length, 0);
  assert.equal(desk.harness.calls.length, replies);
  assert.equal(desk.messages(desk.id).at(-1)!.text, "Action 'Run close_position' rejected by cockpit.");
});

test("an action running when the process stopped is closed as unknown and never run again", async () => {
  const desk = await proposedClose();
  desk.db.run("UPDATE bridge_actions SET status = 'confirmed'");
  desk.bridge.start();
  assert.equal(desk.action().status, "failed");
  assert.match(desk.action().result_reasons[0]!, /unknown/);
  assert.equal((await desk.decide(1)).ok, false);
  assert.equal(desk.broker.closed_positions.length, 0);
});

test("an action whose command was started under its key is not sent again", async () => {
  const desk = await proposedClose();
  desk.events.append({
    type: "command.started", subject: "command:ClosePosition", payload: {}, actor: "luca",
    commandId: "bridge-action:1",
  });
  const result = await desk.decide(1);
  assert.deepEqual([result.ok, desk.action().status], [false, "failed"]);
  assert.equal(desk.broker.closed_positions.length, 0);
});

/** A desk with one buy waiting for approval, and the model's proposal to approve it. */
async function proposedApproval() {
  const desk = bridgeDesk(proposing("approve_order", { order_id: 1 }));
  desk.office.flow.approvalMode = "manual";
  await submitAcceptedOrder(desk.office.flow, { ticker: "AAPL", action: "BUY", draft: BUY, context: riskContext() });
  await desk.say("Approve order 1");
  return desk;
}

test("an approval is previewed, then sends the order once confirmed", async () => {
  const desk = await proposedApproval();
  assert.deepEqual(desk.action().preview, { ok: true, reasons: [], detail: { order_id: 1, ticker: "AAPL" } });
  assert.equal(desk.broker.orders.size, 0);
  assert.equal((await desk.decide(1)).data.status, "executed");
  assert.equal(desk.broker.orders.size, 1);
});

test("an approval confirmed after the order expired sends nothing", async () => {
  const desk = await proposedApproval();
  await expirePendingOrders(desk.office.flow, "2030-01-01T00:00:00Z");
  assert.equal(getOrder(desk.db, 1)!.approval_status, "expired");
  const result = await desk.decide(1);
  assert.deepEqual([result.ok, desk.action().status, desk.broker.orders.size], [false, "failed", 0]);
});

test("a resume is only proposed: the halt stays until the user confirms", async () => {
  const desk = bridgeDesk(proposing("resume", {}));
  await desk.run("halt", { confirm: true });
  await desk.say("Resume trading");
  assert.equal(isHalted(desk.db), true);
  await desk.decide(1);
  assert.equal(isHalted(desk.db), false);
});
