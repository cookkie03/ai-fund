/** The dispatch of commands: one handler per name, validation, and each key run once. */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import { UNKNOWN_OUTCOME } from "../../../src/runtime/commands/execute.ts";
import { COMMANDS, done, local } from "../../../src/runtime/commands/table.ts";
import { breakMethod } from "../../execution/desk.ts";
import { commandDesk } from "./desk.ts";

const TASK = { agent: "market_analyst", ticker: "aapl", reason: "Look" };

test("only Bridge names can be registered from outside", async () => {
  assert.throws(() => commandDesk({ bridge: { halt: COMMANDS.halt } }), /Not Bridge commands: halt/);

  const bridge = { bridge_stop: local("BridgeStop", z.strictObject({}), () => done({ stopped: true })) };
  const desk = commandDesk({ bridge });
  assert.deepEqual((await desk.run("bridge_stop")).data, { stopped: true });
  assert.equal((await desk.run("bridge_say")).ok, false);
});

test("invalid input is thrown and leaves no record", async () => {
  const desk = commandDesk();
  const bad: [string, unknown][] = [
    ["approve_order", { order_id: 1 }],
    ["approve_order", { order_id: 1, confirm: false }],
    ["halt", {}],
    ["resume", {}],
    ["update_risk_limits", { limits: {}, reason: "x" }],
    ["close_position", { ticker: "AAPL" }],
    ["close_position", { ticker: "AAPL", confirm: true, qty: 0 }],
    ["close_position", { ticker: "AAPL", confirm: true, order_type: "limit" }],
    ["modify_exit", { ticker: "AAPL", confirm: true }],
    ["modify_exit", { ticker: "AAPL", stop_price: 1 }],
    ["enqueue_task", { ...TASK, extra: 1 }],
    ["change_task", { task_id: 1, action: "move" }],
    ["change_task", { task_id: 1, action: "cancel", when_ts: "2026-06-02T10:00:00Z" }],
    ["change_task", { task_id: 1, action: "move", when_ts: "2026-06-02T10:00:00" }],
    ["add_dossier_note", { ticker: "no spaces", text: "x" }],
    ["upsert_annotation", { id: "a", ticker: "AAPL", drawing: { type: "line", points: [] } }],
  ];
  for (const [name, payload] of bad) {
    await assert.rejects(desk.run(name, payload), z.ZodError, `${name} ${JSON.stringify(payload)}`);
  }
  assert.equal(desk.count("events"), 0);
});

test("a key runs once: retries and concurrent calls get the stored result", async () => {
  const desk = commandDesk();
  const first = await desk.execute("enqueue_task", TASK, "cli", "same");
  assert.deepEqual(await desk.execute("enqueue_task", TASK, "cli", "same"), first);
  assert.equal(desk.count("scheduled_tasks"), 1);

  const limits = { limits: { max_open_positions: 12 }, reason: "ok", confirm: true };
  const both = await Promise.all([1, 2].map(() => desk.execute("update_risk_limits", limits, "cli", "limits")));
  assert.deepEqual(both[0], both[1]);
  assert.equal(desk.count("risk_limits_versions"), 1);
});

test("two concurrent calls of a command that reaches the broker run it once", async () => {
  const desk = commandDesk();
  await desk.buy();
  const close = { ticker: "AAPL", confirm: true };
  const both = await Promise.all([1, 2].map(() => desk.execute("close_position", close, "cli", "close")));
  assert.deepEqual(both[0], both[1]);
  assert.equal(desk.broker.closed_positions.length, 1);
  assert.deepEqual(await desk.execute("close_position", close, "cli", "close"), both[0]);
  assert.equal(desk.broker.closed_positions.length, 1);
});

test("the record carries the command's name, result, actor and key", async () => {
  const desk = commandDesk();
  await desk.execute("enqueue_task", TASK, "cli", "k");
  const [event] = desk.events.since(0).filter((one) => one.type === "command.accepted");
  assert.equal(event!.subject, "command:EnqueueTask");
  assert.equal(event!.command_id, "k");
  assert.equal(event!.actor, "cli");
  assert.equal(event!.payload.command, "EnqueueTask");
});

test("the reason given for a sale is kept in its record", async () => {
  const desk = commandDesk();
  await desk.buy();
  await desk.execute("close_position", { ticker: "AAPL", confirm: true, reason: "Thesis broken" }, "cli", "why");
  const event = desk.events.since(0).find((one) => one.command_id === "why" && one.type === "command.accepted");
  assert.equal(event!.payload.reason, "Thesis broken");
});

for (const [name, payload, table] of [
  ["say", { agent: "pm", chat: "AAPL", text: "Buy?" }, "messages"],
  ["enqueue_task", TASK, "scheduled_tasks"],
] as const) {
  test(`a crash while recording ${name} leaves nothing behind`, async () => {
    const desk = commandDesk();
    const append = desk.events.append;
    desk.events.append = (event) => {
      if (event.type === "command.accepted") throw new Error("Simulated crash");
      return append(event);
    };
    const result = await desk.execute(name, payload, "cli", "atomic");
    assert.deepEqual(result, { ok: false, data: {}, reasons: ["Simulated crash"] });
    assert.equal(desk.count(table), 0);
    assert.deepEqual(desk.types(), ["command.rejected"]);
  });
}

test("a command started and never finished is not run again", async () => {
  const desk = commandDesk();
  await desk.buy();
  const append = desk.events.append;
  // The process dies after the broker was called: no result is ever saved.
  desk.events.append = (event) => {
    if (event.type === "command.accepted" || event.type === "command.rejected") throw new Error("killed");
    return append(event);
  };
  await desk.execute("close_position", { ticker: "AAPL", confirm: true }, "cli", "lost");
  desk.events.append = append;

  const restarted = commandDesk({ db: desk.db });
  const retry = await restarted.execute("close_position", { ticker: "AAPL", confirm: true }, "cli", "lost");
  assert.deepEqual(retry, { ok: false, data: {}, reasons: [UNKNOWN_OUTCOME] });
  assert.equal(restarted.broker.closed_positions.length, 0);
});

test("a failure is answered and recorded, and the same key keeps answering it", async () => {
  const desk = commandDesk();
  breakMethod(desk.broker, "getAccount", "account down");
  const first = await desk.execute("reconcile_broker", {}, "cli", "r");
  assert.deepEqual(first, { ok: false, data: {}, reasons: ["account down"] });
  assert.deepEqual(await desk.execute("reconcile_broker", {}, "cli", "r"), first);
});

test("a preview leaves no record, even with a key", async () => {
  const desk = commandDesk();
  const preview = { changes: { approval_mode: "manual" }, reason: "x", dry_run: true };
  assert.equal((await desk.execute("update_settings", preview, "cli", "p")).ok, true);
  assert.equal(desk.count("events") + desk.count("settings_versions"), 0);
});

test("without a broker the order commands are refused and the halt still works", async () => {
  const desk = commandDesk({ broker: false });
  for (const [name, payload] of [
    ["approve_order", { order_id: 1, confirm: true }],
    ["reject_order", { order_id: 1, reason: "no" }],
    ["reconcile_broker", {}],
    ["decide_proposal", { proposal_id: 1, action: "reject", reason: "no", confirm: true }],
  ] as const) {
    assert.match((await desk.run(name, payload)).reasons[0]!, /No broker is configured/, name);
  }
  assert.equal((await desk.run("halt", { confirm: true })).ok, true);
  assert.equal((await desk.run("resume", { confirm: true })).ok, true);
});
