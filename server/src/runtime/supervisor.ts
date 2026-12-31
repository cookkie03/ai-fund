/** One runtime per account: start, restart, stop, and the status the cockpit shows. */
import { errorText, logger } from "../log.ts";
import { Mutex } from "../mutex.ts";
import { migrateLegacyStore } from "../storage/account-env.ts";
import { getDefaultLlmEndpoint, getSecret, listSecretLast4 } from "../storage/control-secrets.ts";
import { getAccount, listAccounts, type AccountRow, type ControlStore } from "../storage/control.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { toIso } from "../clock.ts";
import type { AccountRuntime } from "./types.ts";

const log = logger("runtime.supervisor");

export type AccountStatus = "needs_setup" | "running" | "error" | "stopped";

export type AccountState = {
  account_id: string;
  status: AccountStatus;
  status_detail: string | null;
  missing: string[];
  /** Set while running, and after a stop that failed (so that it can be tried again). */
  runtime: AccountRuntime | null;
  config_version_at_start: number | null;
  started_at: string | null;
};

export type Supervisor = ReturnType<typeof createSupervisor>;

/** What the account lacks before it can start; no secret values. */
export function missingForAccount(store: ControlStore, account: AccountRow): string[] {
  const missing: string[] = [];
  if (!account.broker_url) missing.push("broker_url");
  if (!getSecret(store, account.id, "broker", "api_key")) missing.push("broker_key");
  if (!getSecret(store, account.id, "broker", "secret_key")) missing.push("broker_secret");
  if (!getDefaultLlmEndpoint(store, account.id)) missing.push("llm_endpoint");
  return missing;
}

/** A new account state with empty details. */
function newState(accountId: string, status: AccountStatus, more: Partial<AccountState> = {}): AccountState {
  const empty = { status_detail: null, missing: [], runtime: null, config_version_at_start: null, started_at: null };
  return { account_id: accountId, status, ...empty, ...more };
}

/** The text of an error without any saved key of the account: it is logged and shown in the cockpit. */
function safeDetail(store: ControlStore, accountId: string, error: unknown): string {
  let text = errorText(error);
  try {
    for (const { kind, name } of listSecretLast4(store, accountId)) {
      const value = getSecret(store, accountId, kind, name);
      if (value) text = text.replaceAll(value, "***");
    }
  } catch (readError) {
    log.warning(`Saved keys of ${accountId} unreadable: the error text is withheld`, readError);
    return "The account failed and its saved keys cannot be read";
  }
  return text;
}

/** Stops a runtime, then closes its database; a failed stop is thrown and leaves the database open. */
async function shutDown(runtime: AccountRuntime): Promise<void> {
  await runtime.stop();
  try {
    runtime.db.close();
  } catch (error) {
    log.warning("Closing an account database failed", error);
  }
}

/** Holds one runtime per account; `createRuntime` builds it from the account's row. */
export function createSupervisor(store: ControlStore, createRuntime: (account: AccountRow) => AccountRuntime) {
  const states = new Map<string, AccountState>();
  const locks = new Map<string, Mutex>();
  let closed = false;

  /** Every change of one account goes through its own lock. */
  function locked<T>(accountId: string, work: () => Promise<T>): Promise<T> {
    let lock = locks.get(accountId);
    if (!lock) locks.set(accountId, (lock = new Mutex()));
    return lock.run(work);
  }

  /** Caller holds the lock. */
  async function startAccount(accountId: string): Promise<AccountState | null> {
    const account = getAccount(store, accountId);
    if (!account || closed) return null;
    states.delete(accountId); // while starting, no request reaches the account
    let runtime: AccountRuntime | null = null;
    let state: AccountState;
    try {
      const missing = missingForAccount(store, account);
      if (missing.length > 0) {
        log.warning(`Account ${accountId} (${account.name}) cannot start: missing ${missing.join(", ")}`);
        state = newState(accountId, "needs_setup", { missing });
      } else {
        runtime = createRuntime(account);
        await runtime.start();
        state = newState(accountId, "running", {
          runtime,
          config_version_at_start: account.config_version,
          started_at: toIso(new Date()),
        });
        log.info(`Account ${accountId} (${account.name}) started (${account.db_path})`);
      }
    } catch (error) {
      const detail = safeDetail(store, accountId, error);
      log.error(`Unable to start account ${accountId} (${account.name}): ${detail}`);
      state = newState(accountId, "error", { status_detail: detail });
      if (runtime) {
        try {
          await shutDown(runtime); // releases what a half-done start took
        } catch (stopError) {
          log.error(`Cleaning up account ${accountId} failed: ${safeDetail(store, accountId, stopError)}`);
          state.runtime = runtime;
        }
      }
    }
    states.set(accountId, state);
    return state;
  }

  /**
   * Caller holds the lock. When the runtime cannot be stopped the account stays in error and keeps it,
   * and the error is thrown: a second runtime must never run next to it.
   */
  async function stopAccount(accountId: string): Promise<void> {
    const state = states.get(accountId);
    states.delete(accountId);
    if (!state?.runtime) return;
    try {
      await shutDown(state.runtime);
    } catch (error) {
      const detail = `Could not stop: ${safeDetail(store, accountId, error)}`;
      log.error(`Account ${accountId}: ${detail}`);
      states.set(accountId, newState(accountId, "error", { status_detail: detail, runtime: state.runtime }));
      throw new Error(detail);
    }
  }

  /** Caller holds the lock. */
  async function restartAccount(accountId: string): Promise<AccountState | null> {
    try {
      await stopAccount(accountId);
    } catch {
      return states.get(accountId) ?? null; // already logged, and visible in the state
    }
    return startAccount(accountId);
  }

  /** The runtimes of the accounts that are running. */
  const running = () => listAccounts(store).flatMap(({ id }) => {
    const state = states.get(id);
    return state?.status === "running" && state.runtime ? [state.runtime] : [];
  });

  return {
    /** Starts every configured account side by side; one that fails does not stop the others. */
    async startAll(): Promise<void> {
      migrateLegacyStore(store);
      await Promise.all(
        listAccounts(store).map(({ id }) =>
          locked(id, async () => {
            if (states.get(id)?.status !== "running") await startAccount(id);
          }),
        ),
      );
    },

    /** Stops the account and builds it again; null when it does not exist. */
    restart: (accountId: string) => locked(accountId, () => restartAccount(accountId)),

    /** Restarts only a running account: the others read the change at their next start. */
    restartIfRunning: (accountId: string) =>
      locked(accountId, async () =>
        states.get(accountId)?.status === "running" ? restartAccount(accountId) : null,
      ),

    /** Stops the account; `then` runs before anything else can start it again (used to delete it). */
    stop: (accountId: string, then?: () => void) =>
      locked(accountId, async () => {
        await stopAccount(accountId);
        then?.();
      }),

    /** Stops every account and closes their databases; nothing starts afterwards. */
    async stopAll(): Promise<void> {
      closed = true;
      // Over the locks, not the states: an account that is still starting has no state yet.
      await Promise.allSettled([...locks.keys()].map((id) => locked(id, () => stopAccount(id))));
    },

    /** The state of an account, or null when it does not exist. */
    get(accountId: string): AccountState | null {
      return states.get(accountId) ?? (getAccount(store, accountId) ? newState(accountId, "stopped") : null);
    },

    /** The oldest running account, for the routes without an account in the path. */
    firstRunning: (): AccountRuntime | null => running()[0] ?? null,

    /** The office databases of the running accounts. */
    runningDatabases: (): OfficeDb[] => running().map((runtime) => runtime.db),

    /** True when the configuration changed after the account started. */
    pendingRestart(accountId: string): boolean {
      const started = states.get(accountId)?.config_version_at_start;
      const account = getAccount(store, accountId);
      return started != null && account != null && account.config_version !== started;
    },
  };
}
