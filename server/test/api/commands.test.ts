import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { getAccount } from "../../src/storage/control.ts";
import { engine } from "./fixtures.ts";

/** The JSON body of a response. */
const json = async (response: Response) => (await response.json()) as any;

test("a command reaches the runtime with its actor and key; refresh_data answers 202", async () => {
  const e = await engine();
  const headers = { "Idempotency-Key": "k1", "X-Actor": "cockpit" };
  const response = await e.call("/v1/commands/Enqueue-Task", { method: "POST", body: { agent: "a" }, headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), { ok: true, data: {}, reasons: [] });
  assert.deepEqual(e.runtimes[0]!.calls, [["enqueue_task", { agent: "a" }, "cockpit", "k1"]]);
  assert.equal((await e.call("/acct/acc_1/v1/commands/refresh_data", { method: "POST" })).status, 202);
  assert.deepEqual(e.runtimes[0]!.calls[1], ["refresh_data", {}, "client", null]);
});

test("unknown command 404, not JSON 400, invalid input 422 without the values sent", async () => {
  const e = await engine();
  assert.equal((await e.call("/v1/commands/nope", { method: "POST" })).status, 404);
  assert.equal((await e.call("/v1/commands/say", { method: "POST", body: "{" })).status, 400);
  e.runtimes[0]!.answer = (_name, payload) => {
    z.object({ confirm: z.literal(true) }).parse(payload);
    return { ok: true, data: {}, reasons: [] };
  };
  const response = await e.call("/v1/commands/approve_order", { method: "POST", body: { confirm: "sk-value" } });
  assert.equal(response.status, 422);
  const text = await response.text();
  assert.ok(!text.includes("sk-value"));
  assert.deepEqual(JSON.parse(text).detail[0].loc, ["body", "confirm"]);
});

test("a dossier note and a proposal decision require Idempotency-Key and X-Actor", async () => {
  const e = await engine();
  for (const name of ["add_dossier_note", "decide_proposal"]) {
    const incomplete: Record<string, string>[] = [
      {}, { "Idempotency-Key": "1" }, { "X-Actor": "user" }, { "Idempotency-Key": " ", "X-Actor": "u" },
    ];
    for (const headers of incomplete) {
      const response = await e.call(`/v1/commands/${name}`, { method: "POST", body: {}, headers });
      assert.equal(response.status, 422, name);
    }
  }
  assert.equal(e.runtimes[0]!.calls.length, 0);
});

test("a model change from the account's own path restarts it", async () => {
  const cases: [string, object, boolean][] = [
    ["/acct/acc_1/v1", { "agents.bridge.model": "m" }, true],
    ["/acct/acc_1/v1", { "agents.bridge.endpoint": "u" }, true],
    ["/acct/acc_1/v1", { "limits.max_open_positions": 3 }, false],
    ["/v1", { "agents.bridge.model": "m" }, false],
  ];
  for (const [prefix, changes, restarts] of cases) {
    const e = await engine();
    const before = getAccount(e.store, "acc_1")!.config_version;
    const body = { changes, reason: "r", confirm: true };
    assert.equal((await e.call(`${prefix}/commands/update_settings`, { method: "POST", body })).status, 200);
    assert.equal(e.runtimes.length, restarts ? 2 : 1, `${prefix} ${Object.keys(changes)}`);
    assert.equal(getAccount(e.store, "acc_1")!.config_version, restarts ? before + 1 : before);
  }
  const e = await engine();
  const body = { changes: { "agents.bridge.model": "m" }, reason: "r", dry_run: true };
  await e.call("/acct/acc_1/v1/commands/update_settings", { method: "POST", body });
  assert.equal(e.runtimes.length, 1); // a preview changes nothing
});
