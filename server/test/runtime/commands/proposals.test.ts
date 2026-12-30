/** `decide_proposal`: the user decides in the Portfolio Manager's place, through the same Risk Gate. */
import assert from "node:assert/strict";
import test from "node:test";

import { openCycle } from "../../../src/storage/office/cycles.ts";
import { commandDesk } from "./desk.ts";

/** A desk with one pending proposal to buy AAPL. */
function proposed() {
  const desk = commandDesk();
  desk.db.run(
    "INSERT INTO proposals (ticker, agent, direction, conviction, reason, status, submitted_ts) " +
      "VALUES ('AAPL', 'ticker:AAPL', 'buy', 0.8, 'Setup', 'pending', '2026-06-01T09:00:00Z')",
  );
  /** Decides that proposal as the user would. */
  const decide = (action: string, more: object = {}) =>
    desk.run("decide_proposal", { proposal_id: 1, action, reason: "Mine", confirm: true, ...more }, "luca");
  /** The stored status of that proposal. */
  const status = () => desk.db.get("SELECT status FROM proposals WHERE id = 1")!.status;
  return { ...desk, decide, status };
}

test("accepting sends the order through the Risk Gate and keeps a check to come", async () => {
  const desk = proposed();
  const result = await desk.decide("accept");
  assert.equal(result.ok, true, result.reasons.join());
  assert.equal(result.data.status, "accepted");
  assert.equal(desk.status(), "accepted");
  assert.equal(desk.broker.orders.size, 1);
  assert.equal(desk.count("scheduled_tasks"), 1);
});

test("an order the Risk Gate refuses leaves the proposal deferred", async () => {
  const desk = proposed();
  desk.broker.account = { equity: 100000, cash: 100, buying_power: 100 };
  const result = await desk.decide("accept");
  assert.equal(result.ok, false);
  assert.equal(desk.status(), "deferred");
  assert.equal(desk.broker.orders.size, 0);
});

test("accepting is refused without confirm, while the cycle runs, and for an unknown proposal", async () => {
  const desk = proposed();
  assert.deepEqual((await desk.decide("accept", { confirm: false })).reasons,
    ["decide_proposal requires confirm: true"]);
  openCycle(desk.db, { ticker: "AAPL" });
  assert.match((await desk.decide("accept")).reasons[0]!, /cycle is active/);
  assert.match((await desk.decide("accept", { proposal_id: 9 })).reasons[0]!, /unknown proposal/);
  assert.equal(desk.status(), "pending");
});

test("reject, defer and a second decision", async () => {
  const desk = proposed();
  assert.match((await desk.decide("defer")).reasons[0]!, /Defer requires/);
  assert.deepEqual((await desk.decide("reject")).data, { id: 1, status: "rejected" });
  assert.equal((await desk.decide("accept")).ok, false);
  assert.equal(desk.status(), "rejected");
  assert.equal(desk.broker.orders.size, 0);
});

test("defer with a date keeps the proposal and schedules the check", async () => {
  const desk = proposed();
  const result = await desk.decide("defer", { when: "2026-06-10T12:00:00Z" });
  assert.equal(result.ok, true, result.reasons.join());
  assert.equal(desk.status(), "deferred");
  assert.equal(desk.count("scheduled_tasks"), 1);
});
