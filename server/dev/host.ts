/**
 * The cockpit on a synthetic office, for development and the browser tests. The program is the real one; the
 * broker, the market data and the model are invented, and nothing leaves this computer.
 *
 *     node dev/host.ts --data-dir DIR [--port 8790] [--step-seconds 0.3] [--empty]
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { updateSettings } from "../src/config/settings-store.ts";
import { DATA_DIR, DB } from "../src/config/env.ts";
import { dec } from "../src/decimal.ts";
import { startEngine } from "../src/engine.ts";
import { logger } from "../src/log.ts";
import { createAccountRuntime } from "../src/runtime/account-runtime.ts";
import { accountEnv } from "../src/storage/account-env.ts";
import { setSecret, upsertLlmEndpoint } from "../src/storage/control-secrets.ts";
import {
  accountDbPath, createAccount, listAccounts, nextAccountId, openControlStore,
} from "../src/storage/control.ts";
import { openOfficeDb, type OfficeDb } from "../src/storage/office-db.ts";
import { latestPortfolioSnapshot } from "../src/storage/office/versions.ts";
import { FakeBroker } from "../test/brokers/fake-broker.ts";
import { syntheticFeeds } from "./market.ts";
import { seedScenario } from "./scenario/index.ts";
import { scriptedOffice } from "./scripted-office.ts";

const log = logger("dev.host");
const ACCOUNT_NAMES = ["Synthetic account", "Second account"];
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/** The in-memory broker of the tests, holding the positions of the last stored snapshot. */
class SyntheticBroker extends FakeBroker {
  /** Reads cash, equity and positions from the snapshot, and lists the orders that protect or wait. */
  load(db: OfficeDb): void {
    const snapshot = latestPortfolioSnapshot(db);
    if (!snapshot) return;
    this.account = { equity: snapshot.equity, cash: snapshot.cash, buying_power: snapshot.cash };
    this.positions = JSON.parse(snapshot.positions_json);
    for (const position of this.positions) this.market_prices.set(position.symbol, dec(position.current_price ?? 0));
    const orders = db.all(
      "SELECT o.*, t.stop_price, t.target_price, t.qty FROM orders o LEFT JOIN trades t " +
        "ON t.entry_order_id = o.id AND t.closed_ts IS NULL " +
        "WHERE o.broker_order_id IS NOT NULL AND (t.id IS NOT NULL OR o.status = 'submitted')",
    );
    for (const row of orders) {
      const draft = JSON.parse(row.draft_json);
      const quantity = dec(row.qty ?? draft.quantity);
      const filled = row.status === "filled";
      this.orders.set(row.broker_order_id, {
        id: row.broker_order_id, client_order_id: row.client_order_id, symbol: row.ticker, side: row.side,
        status: row.status, quantity, limit_price: dec(draft.entry), stop_loss: dec(row.stop_price ?? draft.stop),
        take_profit: dec(row.target_price ?? draft.take_profit), filled_quantity: filled ? quantity : dec(0),
        average_fill_price: filled ? dec(draft.entry) : null, asset_class: "us_equity", order_type: "limit",
        order_class: "bracket", notional: null, stop_price: null, submitted_at: null, filled_at: null,
        updated_at: null, replaced_by: null, legs: [],
      });
      this.client_map.set(row.client_order_id, row.broker_order_id);
    }
    this.history = [...this.orders.values()];
  }
}

/** Refuses every request that would leave this computer: news feeds, vendors, models and brokers. */
function refuseOutsideConnections(): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!LOCAL_HOSTS.includes(url.hostname)) throw new Error(`The synthetic office is offline: ${url.host} refused`);
    return realFetch(input, init);
  };
}

/** The two invented accounts, made only in a folder that has none. */
function createAccounts(directory: string): void {
  const store = openControlStore(directory);
  try {
    if (listAccounts(store).length > 0) return;
    for (const name of ACCOUNT_NAMES) {
      const path = accountDbPath(nextAccountId(store), directory);
      const account = createAccount(store, name, "alpaca", "https://broker.invalid", path);
      // The folder is made after the account: an id whose folder exists is never given out again.
      mkdirSync(dirname(path), { recursive: true });
      setSecret(store, account.id, "broker", "api_key", "synthetic");
      setSecret(store, account.id, "broker", "secret_key", "synthetic");
      upsertLlmEndpoint(store, account.id, "synthetic", "https://model.invalid", "scripted", true);
    }
  } finally {
    store.db.close();
  }
}

/** Gives a new account database manual approvals and, when asked, the scenario. */
function prepareDatabase(path: string, seeded: boolean): void {
  const db = openOfficeDb(path);
  try {
    updateSettings(db, { approval_mode: "manual" }, { actor: "luca", reason: "Approve every order", confirm: true });
    if (seeded) seedScenario(db);
  } finally {
    db.close();
  }
}

export type HostOptions = { dataDir: string; port: number; stepSeconds?: number; empty?: boolean };

/** Starts the engine on the synthetic office; a data folder used before is opened as it is. */
export async function startSyntheticHost({ dataDir, port, stepSeconds = 0.3, empty = false }: HostOptions) {
  refuseOutsideConnections();
  const directory = resolve(dataDir);
  createAccounts(directory);
  return startEngine({
    host: "127.0.0.1",
    port,
    env: { [DATA_DIR]: directory },
    createRuntime: (account, store) => {
      const env = accountEnv(store, account, {});
      const path = env[DB]!;
      const isNew = !existsSync(path);
      const seeded = isNew && !empty && account.id === "acc_1";
      if (isNew) prepareDatabase(path, seeded);
      const broker = new SyntheticBroker();
      let database: OfficeDb | null = null;
      const harness = scriptedOffice(() => database!, stepSeconds);
      const runtime = createAccountRuntime({ env, broker, harness, feeds: syntheticFeeds, openStream: null });
      database = runtime.db;
      broker.load(runtime.db);
      // Saved after the account was built, so that Settings shows a change waiting for a restart.
      if (seeded) {
        const change = { actor: "luca", reason: "Try 15m", confirm: true };
        updateSettings(runtime.db, { "market.bar_timeframe": "15m" }, change);
      }
      return runtime;
    },
  });
}

/** Reads the command line, serves until Ctrl+C or SIGTERM, then stops. */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "8790" },
      "data-dir": { type: "string" },
      "step-seconds": { type: "string", default: "0.3" },
      empty: { type: "boolean", default: false },
    },
  });
  if (!values["data-dir"]) throw new Error("--data-dir is required");
  const engine = await startSyntheticHost({
    dataDir: values["data-dir"], port: Number(values.port), stepSeconds: Number(values["step-seconds"]),
    empty: values.empty,
  });
  log.info(`Synthetic office on http://127.0.0.1:${engine.port} (Ctrl+C to stop)`);
  await new Promise<void>((done) => {
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });
  await engine.stop();
}

if (import.meta.main) await main();
