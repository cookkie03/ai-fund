import assert from "node:assert/strict";
import { test } from "node:test";
import { createSupervisor } from "../../src/runtime/supervisor.ts";
import { createAccount, deleteAccount, openControlStore } from "../../src/storage/control.ts";
import { addAccount, fakeRuntime, tempDir, type FakeRuntime } from "../api/fixtures.ts";

/** Waits a few milliseconds. */
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** A supervisor over `names` accounts; `change` alters each new fake runtime. */
function setup(names: string[] = ["Main"], change: (runtime: FakeRuntime) => void = () => {}) {
  const store = openControlStore(tempDir());
  for (const name of names) addAccount(store, name);
  const built: FakeRuntime[] = [];
  const supervisor = createSupervisor(store, (account) => {
    const runtime = fakeRuntime(account);
    change(runtime);
    built.push(runtime);
    return runtime;
  });
  return { store, supervisor, built };
}

test("an incomplete account needs a setup", async () => {
  const { store, supervisor, built } = setup([]);
  createAccount(store, "Empty", "alpaca", null, "x.db");
  await supervisor.startAll();
  const state = supervisor.get("acc_1")!;
  assert.equal(state.status, "needs_setup");
  assert.deepEqual(state.missing, ["broker_url", "broker_key", "broker_secret", "llm_endpoint"]);
  assert.equal(built.length, 0);
  assert.equal(supervisor.get("acc_999"), null);
});

test("accounts start side by side and a failed one does not stop the others", async () => {
  let starting = 0;
  let together = 0;
  const { supervisor, built } = setup(["Broken", "Main"], (runtime) => {
    runtime.start = async () => {
      together = Math.max(together, ++starting);
      await pause();
      starting -= 1;
      if (runtime.accountLabel === "Broken") throw new Error("handshake failed for AK1-broker-key");
    };
  });
  await supervisor.startAll();
  assert.equal(together, 2);
  const broken = supervisor.get("acc_1")!;
  assert.equal(broken.status, "error");
  assert.equal(broken.status_detail, "handshake failed for ***");
  assert.equal(broken.runtime, null);
  assert.ok(built[0]!.stopped, "what a half-done start took is released");
  assert.equal(supervisor.firstRunning()!.accountLabel, "Main");
  assert.equal(supervisor.runningDatabases().length, 1);
  assert.equal((await supervisor.restart("acc_1"))!.status, "error");
});

test("two restarts at once never run two runtimes", async () => {
  let alive = 0;
  let most = 0;
  const { supervisor, built } = setup(["Main"], (runtime) => {
    runtime.start = async () => {
      most = Math.max(most, ++alive);
      await pause();
    };
    runtime.stop = async () => {
      await pause();
      alive -= 1;
    };
  });
  await supervisor.startAll();
  await Promise.all([supervisor.restart("acc_1"), supervisor.restart("acc_1")]);
  assert.equal(most, 1);
  assert.equal(alive, 1);
  assert.equal(built.length, 3);
  assert.equal(await supervisor.restart("acc_9"), null);
});

test("restartIfRunning leaves a stopped account alone", async () => {
  const { supervisor, built } = setup();
  assert.equal(await supervisor.restartIfRunning("acc_1"), null);
  assert.equal(built.length, 0);
  assert.equal(supervisor.get("acc_1")!.status, "stopped");
});

test("a runtime that cannot be stopped is never doubled", async () => {
  let fails = true;
  const { supervisor, built } = setup(["Main"], (runtime) => {
    runtime.stop = async () => {
      if (fails) throw new Error("still busy");
    };
  });
  await supervisor.startAll();
  const state = (await supervisor.restart("acc_1"))!;
  assert.equal(state.status, "error");
  assert.equal(state.status_detail, "Could not stop: still busy");
  assert.equal(built.length, 1);
  await assert.rejects(supervisor.stop("acc_1"), /still busy/);
  assert.equal(supervisor.firstRunning(), null);
  fails = false;
  assert.equal((await supervisor.restart("acc_1"))!.status, "running");
  assert.equal(built.length, 2);
});

test("a queued restart does not bring back a deleted account", async () => {
  const { store, supervisor, built } = setup();
  await supervisor.startAll();
  const stopping = supervisor.stop("acc_1", () => deleteAccount(store, "acc_1"));
  assert.equal(await supervisor.restart("acc_1"), null);
  await stopping;
  assert.equal(built.length, 1);
});

test("stopAll waits for a start in progress, closes the databases and allows no new start", async () => {
  const { supervisor, built } = setup(["Main", "Second"], (runtime) => {
    runtime.start = pause;
  });
  const starting = supervisor.startAll();
  await new Promise((resolve) => setImmediate(resolve)); // both are now starting
  await supervisor.stopAll();
  await starting;
  assert.ok(built.every((runtime) => runtime.stopped));
  assert.throws(() => built[0]!.db.all("SELECT 1"));
  assert.equal(supervisor.firstRunning(), null);
  assert.equal(await supervisor.restart("acc_1"), null);
  assert.equal(built.length, 2);
});
