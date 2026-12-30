/** A running engine for the API tests: real control store, supervisor and app, a fake account runtime. */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createApp, type AppOptions } from "../../src/api/app.ts";
import type { Resolve } from "../../src/api/commands.ts";
import { createEventLog, type EventListener } from "../../src/runtime/events.ts";
import { createSupervisor } from "../../src/runtime/supervisor.ts";
import type { AccountRuntime, CommandResult } from "../../src/runtime/types.ts";
import { openAuthDb } from "../../src/storage/auth.ts";
import { setSecret, upsertLlmEndpoint } from "../../src/storage/control-secrets.ts";
import { accountDbPath, createAccount, openControlStore, type AccountRow, type ControlStore } from "../../src/storage/control.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";

export const PASSWORD = "correct horse battery";
export const BROKER_URL = "https://broker.example";

export type FakeRuntime = AccountRuntime & {
  calls: unknown[][];
  stopped: boolean;
  listeners: number;
  answer: (name: string, payload: unknown) => CommandResult;
};

/** An account runtime that only keeps its event log and remembers what it was asked. */
export function fakeRuntime(account: Pick<AccountRow, "name">): FakeRuntime {
  const db = openOfficeDb(":memory:");
  const log = createEventLog(db);
  const runtime = {
    accountLabel: account.name,
    db,
    calls: [] as unknown[][],
    stopped: false,
    listeners: 0,
    answer: (_name: string, _payload: unknown): CommandResult => ({ ok: true, data: {}, reasons: [] }),
    events: {
      ...log,
      /** Listens for events and counts the active listeners. */
      listen(listener: EventListener) {
        const off = log.listen(listener);
        runtime.listeners += 1;
        return () => {
          off();
          runtime.listeners -= 1;
        };
      },
    },
    /** Records the command and returns the fake answer. */
    async execute(name: string, payload: unknown, actor: string, commandId?: string | null) {
      runtime.calls.push([name, payload, actor, commandId]);
      return runtime.answer(name, payload);
    },
    /** Starts nothing in the fake runtime. */
    async ensureBriefingSummary() {},
    async start() {},
    /** Records that the fake runtime was stopped. */
    async stop() {
      runtime.stopped = true;
    },
  } as unknown as FakeRuntime;
  return runtime;
}

/** Stands in for the reads of another module. */
export function fakeReads(resolve: Resolve): Hono {
  const app = new Hono();
  app.get("/health", (c) => c.json({ account_label: resolve(c).accountLabel }));
  app.get("/read/:name", (c) => c.json({ name: c.req.param("name"), account: resolve(c).accountLabel }));
  return app;
}

/** A new empty temporary folder. */
export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "api-"));
}

/** A complete account: broker keys and a default LLM endpoint. Short values show as `****`. */
export function addAccount(store: ControlStore, name = "Main"): AccountRow {
  const account = createAccount(store, name, "alpaca", BROKER_URL, accountDbPath(`acc_${name}`, store.dataDir));
  setSecret(store, account.id, "broker", "api_key", "AK1-broker-key");
  setSecret(store, account.id, "broker", "secret_key", "SK1-broker-secret");
  upsertLlmEndpoint(store, account.id, "openrouter", "https://openrouter.ai/api/v1", "model", true);
  setSecret(store, account.id, "llm", "openrouter", "LK1-llm-key");
  return account;
}

export type Request = { method?: string; body?: unknown; headers?: Record<string, string> };

/** An app over a new data directory; `running` starts the accounts that are complete. */
export async function engine(setup: Partial<AppOptions> & { accounts?: string[]; running?: boolean; dir?: string } = {}) {
  const { accounts = ["Main"], running = true, dir = tempDir(), ...options } = setup;
  const store = openControlStore(dir);
  for (const name of accounts) addAccount(store, name);
  const runtimes: FakeRuntime[] = [];
  const supervisor = createSupervisor(store, (account) => {
    const runtime = fakeRuntime(account);
    runtimes.push(runtime);
    return runtime;
  });
  if (running) await supervisor.startAll();
  const authStore = openAuthDb(join(dir, "control.db"));
  const app = createApp({ supervisor, authStore, controlStore: store, readRoutes: fakeReads, frontendDir: dir, ...options });
  const token = readFileSync(join(dir, "internal-token"), "utf8");
  const readOnlyToken = readFileSync(join(dir, "read-only-token"), "utf8");

  /** A request with no credential of its own, like a browser; `body` is sent as JSON unless it is text. */
  const anonymous = async (path: string, { method = "GET", body, headers = {} }: Request = {}) =>
    app.request(path, {
      method,
      headers: { host: "localhost", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  /** A request with the internal token. */
  const call = (path: string, request: Request = {}) =>
    anonymous(path, { ...request, headers: { authorization: `Bearer ${token}`, ...request.headers } });

  return { app, dir, store, supervisor, authStore, runtimes, token, readOnlyToken, anonymous, call };
}
