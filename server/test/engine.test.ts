/** The whole program: it starts an account, answers the command line, works and stops cleanly. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { scriptedHarness } from "../src/agents/scripted-harness.ts";
import type { TradeUpdate } from "../src/brokers/types.ts";
import { createClient } from "../src/client.ts";
import { API_HOST, DATA_DIR } from "../src/config/env.ts";
import { startEngine } from "../src/engine.ts";
import { createAccountRuntime, type AccountParts } from "../src/runtime/account-runtime.ts";
import { accountEnv } from "../src/storage/account-env.ts";
import { openControlStore } from "../src/storage/control.ts";
import { openOfficeDb } from "../src/storage/office-db.ts";
import { FakeBroker } from "./brokers/fake-broker.ts";
import { addAccount, tempDir } from "./api/fixtures.ts";

/** A feed without data: no test reaches a vendor. */
const nothing = async () => [];

/** A running program with one account, a fake broker and scripted agents. */
async function start(t: TestContext, options: { directory?: string; parts?: Partial<AccountParts> } = {}) {
  const directory = options.directory ?? tempDir();
  const env = { [DATA_DIR]: directory, [API_HOST]: "127.0.0.1" };
  if (!options.directory) {
    const store = openControlStore(directory);
    addAccount(store);
    store.db.close();
  }
  const broker = new FakeBroker();
  const engine = await startEngine({
    host: "127.0.0.1", port: 0, env,
    createRuntime: (account, store) => createAccountRuntime({
      env: accountEnv(store, account, {}),
      broker,
      harness: scriptedHarness(() => ({ content: "OK" })),
      feeds: new Proxy({}, { get: () => nothing }),
      openStream: null,
      ...options.parts,
    }),
  });
  let stopped = false;
  /** Stops the program once. */
  const stop = async () => {
    if (!stopped) await engine.stop();
    stopped = true;
  };
  t.after(stop);
  /** A client of this program. */
  const client = (readOnly = false) => createClient({ url: `http://127.0.0.1:${engine.port}`, env, readOnly });
  return { ...engine, stop, client, directory, broker, env };
}

test("one program serves the reads and the commands of its account", async (t) => {
  const { client, supervisor, directory, stop, env, controlStore } = await start(t);
  assert.equal(supervisor.get("acc_1")!.status, "running");
  const db = supervisor.firstRunning()!.db;
  const path = db.path;
  assert.equal((await client(true).read("watchlist")).length, 10);
  assert.equal((await client(true).health()).account_label, "Main");

  await client().command("add_watchlist", { ticker: "amd", note: "x" }, "one");
  assert.ok((await client().read("watchlist")).some((row: { ticker: string }) => row.ticker === "AMD"));
  await assert.rejects(client(true).command("add_watchlist", { ticker: "KO" }, "two"), { code: "unauthorized" });
  await assert.rejects(client().read("nonsense"), { code: "not_found" });
  await assert.rejects(client().command("add_watchlist", { nope: 1 }, "three"), { code: "invalid_input" });

  await assert.rejects(startEngine({ host: "127.0.0.1", port: 0, env }), /already running/);
  assert.equal(controlStore.dataDir, directory);
  await stop();
  const closed = openOfficeDb(path);
  t.after(() => closed.close());
  const events = closed.all("SELECT type FROM events WHERE type LIKE 'runtime.%'").map((row) => row.type);
  assert.deepEqual(events, ["runtime.started", "runtime.stopped"]);
});

test("saved settings apply at once, and an emptied watchlist stays empty after a restart", async (t) => {
  const first = await start(t);
  const runtime = first.supervisor.firstRunning()!;
  for (const { ticker } of await first.client().read("watchlist")) {
    await first.client().command("remove_watchlist", { ticker }, `remove-${ticker}`);
  }
  await first.client().command("update_settings", { changes: { max_parallel: 5 }, reason: "more" }, "s");
  const settings = await first.client().read("settings");
  assert.deepEqual(settings.pending_restart, []);
  assert.equal(runtime.events.since(0).filter((event) => event.type === "settings.updated").length, 1);
  await first.stop();
  const second = await start(t, { directory: first.directory });
  assert.deepEqual(await second.client().read("watchlist"), []);
});

test("a trade update refreshes the portfolio at once", async (t) => {
  let update: ((update: TradeUpdate) => unknown) | undefined;
  const { supervisor } = await start(t, {
    parts: {
      openStream: (handlers) => {
        update = handlers.onTradeUpdate;
        return { connected: true, lastError: null, start() {}, async stop() {} };
      },
    },
  });
  const { db } = supervisor.firstRunning()!;
  const broker = supervisor.firstRunning()!.broker as FakeBroker;
  broker.account = { equity: 90000, cash: 50000, buying_power: 50000 };
  await update!({ event: "fill", order: { id: "42", side: "buy", symbol: "AAPL" } } as unknown as TradeUpdate);
  const actors = db.all("SELECT actor FROM events WHERE type = 'portfolio.synced'").map((row) => row.actor);
  assert.deepEqual(actors, ["system:startup", "system:broker_trade_update"]);
});
