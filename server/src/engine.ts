/** The whole program in one process: the accounts with their agents, the backups, and the server of the cockpit. */
import { serve, type ServerType } from "@hono/node-server";
import { once } from "node:events";
import { join } from "node:path";
import { createApp } from "./api/app.ts";
import { marketRoutes } from "./api/market.ts";
import { readRoutes } from "./api/reads.ts";
import { API_TOKEN, envValue, type Env } from "./config/env.ts";
import { backupDir, dataDir } from "./config/paths.ts";
import { logger } from "./log.ts";
import { createAccountRuntime } from "./runtime/account-runtime.ts";
import { createBackupLoop } from "./runtime/backup-loop.ts";
import { createSupervisor } from "./runtime/supervisor.ts";
import type { AccountRuntime } from "./runtime/types.ts";
import { accountEnv } from "./storage/account-env.ts";
import { openAuthDb } from "./storage/auth.ts";
import { openControlStore, type AccountRow, type ControlStore } from "./storage/control.ts";
import { lockDatabase } from "./storage/database.ts";

const log = logger("engine");

export type EngineOptions = {
  host: string;
  /** 0 takes a free port. */
  port: number;
  env?: Env;
  /** The built cockpit, when it is not in its usual folder. */
  frontendDir?: string;
  /** Builds the runtime of an account; tests and the demo replace it. */
  createRuntime?: (account: AccountRow, store: ControlStore) => AccountRuntime;
};

/** Starts every configured account and the server; `stop` ends everything and closes the databases. */
export async function startEngine(options: EngineOptions) {
  const { host, port, env = process.env } = options;
  const directory = dataDir(env);
  const controlStore = openControlStore(directory);
  let unlock: () => void;
  try {
    unlock = lockDatabase(join(directory, "control.db")); // one program per data directory
  } catch (error) {
    controlStore.db.close();
    throw error;
  }

  const authStore = openAuthDb(join(directory, "control.db"));
  const createRuntime = options.createRuntime
    ?? ((account, store) => createAccountRuntime({ env: accountEnv(store, account, env) }));
  const supervisor = createSupervisor(controlStore, (account) => createRuntime(account, controlStore));
  const backups = createBackupLoop(directory, backupDir(directory, env), supervisor.runningDatabases);
  let server: ServerType | null = null;

  /** Closes the server, stops the accounts, then closes the databases. */
  async function stop(): Promise<void> {
    if (server) {
      server.close();
      if ("closeAllConnections" in server) server.closeAllConnections(); // an open cockpit keeps its stream for ever
    }
    backups.stop();
    await supervisor.stopAll();
    authStore.close();
    controlStore.db.close();
    unlock();
  }

  try {
    const app = createApp({
      supervisor, authStore, controlStore, readRoutes, marketRoutes,
      frontendDir: options.frontendDir, token: envValue(API_TOKEN, env),
    });
    server = serve({ fetch: app.fetch, hostname: host, port });
    await once(server, "listening"); // rejects when the port is taken, before any agent starts
    server.on("error", (error) => log.error("Server error", error));
    await supervisor.startAll();
    backups.start();
  } catch (error) {
    await stop();
    throw error;
  }

  const address = server.address();
  return { supervisor, controlStore, stop, port: typeof address === "object" && address ? address.port : port };
}
