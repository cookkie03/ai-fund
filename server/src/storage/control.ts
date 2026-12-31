/**
 * Accounts in `<data_dir>/control.db`, next to the auth tables. Secrets are encrypted at rest and
 * only their last four characters are ever returned.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { toIso } from "../clock.ts";
import { dataDir as defaultDataDir } from "../config/paths.ts";
import { getSecret, listLlmEndpoints, listSecretLast4 } from "./control-secrets.ts";
import { Database, type Param } from "./database.ts";
import { last4 } from "./secret-crypto.ts";

const ACCOUNT_ID_PREFIX = "acc_";
const SELECT_ACCOUNT = "SELECT id, name, broker_kind, broker_url, db_path, created_at, config_version FROM accounts";

export type AccountRow = {
  id: string;
  name: string;
  broker_kind: string | null;
  broker_url: string | null;
  db_path: string;
  created_at: string;
  config_version: number;
};

/** The open control database and the data directory that holds its master key. */
export type ControlStore = { db: Database; dataDir: string };

/** Opens (and creates) the account tables of `<dataDir>/control.db`. */
export function openControlStore(dataDir = defaultDataDir()): ControlStore {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, "control.db"));
  // Existing installations were written without enforcement and may hold rows of deleted accounts.
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      broker_kind TEXT,
      broker_url TEXT,
      db_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      config_version INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS account_secrets (
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      value_encrypted BLOB NOT NULL,
      updated_ts TEXT NOT NULL,
      PRIMARY KEY (account_id, kind, name),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS llm_endpoints (
      account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      model TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, name),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );
  `);
  return { db, dataDir };
}

/** The office database of a new account. */
export function accountDbPath(accountId: string, dataDir = defaultDataDir()): string {
  return join(dataDir, "accounts", accountId, "office.db");
}

/**
 * The first unused id after the highest one. A deleted account keeps its folder on disk, and in older
 * installations its keys: such an id is skipped, or a new account would trade with them.
 */
export function nextAccountId(store: ControlStore): string {
  const numbers = listAccounts(store).map((account) => Number(account.id.slice(ACCOUNT_ID_PREFIX.length)));
  let number = Math.max(0, ...numbers) + 1;
  while (isIdTaken(store, `${ACCOUNT_ID_PREFIX}${number}`)) number += 1;
  return `${ACCOUNT_ID_PREFIX}${number}`;
}

/** True when the account id is used, or data of an account with that id is still left. */
function isIdTaken(store: ControlStore, id: string): boolean {
  if (existsSync(join(store.dataDir, "accounts", id))) return true;
  const left = "SELECT 1 FROM account_secrets WHERE account_id = ? UNION SELECT 1 FROM llm_endpoints WHERE account_id = ?";
  return store.db.get(left, id, id) !== undefined;
}

/** All accounts, oldest first. */
export function listAccounts(store: ControlStore): AccountRow[] {
  return store.db.all<AccountRow>(`${SELECT_ACCOUNT} ORDER BY created_at`);
}

/** One account, or null. */
export function getAccount(store: ControlStore, accountId: string): AccountRow | null {
  return store.db.get<AccountRow>(`${SELECT_ACCOUNT} WHERE id = ?`, accountId) ?? null;
}

/** The account with this name, or null. */
export function getAccountByName(store: ControlStore, name: string): AccountRow | null {
  return store.db.get<AccountRow>(`${SELECT_ACCOUNT} WHERE name = ?`, name) ?? null;
}

/** Adds an account; the name must be new. */
export function createAccount(
  store: ControlStore,
  name: string,
  brokerKind: string,
  brokerUrl: string | null,
  dbPath: string,
): AccountRow {
  return store.db.transaction(() => {
    if (getAccountByName(store, name)) throw new Error(`Account name already exists: '${name}'`);
    const id = nextAccountId(store);
    store.db.run(
      `INSERT INTO accounts (id, name, broker_kind, broker_url, db_path, created_at, config_version)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      id, name, brokerKind, brokerUrl, dbPath, toIso(new Date()),
    );
    return getAccount(store, id)!;
  });
}

/** Changes the given fields; an empty `broker_url` clears the address. */
export function updateAccount(
  store: ControlStore,
  accountId: string,
  changes: { name?: string | null; broker_kind?: string | null; broker_url?: string | null },
): AccountRow {
  return store.db.transaction(() => {
    const account = getAccount(store, accountId);
    if (!account) throw new Error(`Unknown account: '${accountId}'`);
    const { name, broker_kind: kind, broker_url: url } = changes;
    if (name != null && name !== account.name && getAccountByName(store, name)) {
      throw new Error(`Account name already exists: '${name}'`);
    }
    const fields: string[] = [];
    const params: Param[] = [];
    if (name != null) {
      fields.push("name = ?");
      params.push(name);
    }
    if (kind != null) {
      fields.push("broker_kind = ?");
      params.push(kind);
    }
    if (url != null) {
      fields.push("broker_url = ?");
      params.push(url || null);
    }
    if (fields.length > 0) {
      store.db.run(
        `UPDATE accounts SET ${fields.join(", ")}, config_version = config_version + 1 WHERE id = ?`,
        ...params, accountId,
      );
    }
    return getAccount(store, accountId)!;
  });
}

/** Marks the connection settings as changed, so the supervisor restarts the account. */
export function bumpConfigVersion(store: ControlStore, accountId: string): void {
  const result = store.db.run("UPDATE accounts SET config_version = config_version + 1 WHERE id = ?", accountId);
  if (result.changes === 0) throw new Error(`Unknown account: '${accountId}'`);
}

/** Removes the account with its keys and endpoints; its database folder stays on disk. */
export function deleteAccount(store: ControlStore, accountId: string): void {
  store.db.transaction(() => {
    store.db.run("DELETE FROM account_secrets WHERE account_id = ?", accountId);
    store.db.run("DELETE FROM llm_endpoints WHERE account_id = ?", accountId);
    store.db.run("DELETE FROM accounts WHERE id = ?", accountId);
  });
}

/** The account as the API shows it (without the running status): no secret values. */
export function accountSnapshot(store: ControlStore, accountId: string) {
  const account = getAccount(store, accountId);
  if (!account) return null;
  const secrets = listSecretLast4(store, accountId);
  return {
    id: account.id,
    name: account.name,
    broker: {
      kind: account.broker_kind,
      url: account.broker_url,
      key_last4: last4(getSecret(store, accountId, "broker", "api_key")),
      secret_set: Boolean(getSecret(store, accountId, "broker", "secret_key")),
    },
    llm_endpoints: listLlmEndpoints(store, accountId).map((endpoint) => ({
      name: endpoint.name,
      base_url: endpoint.base_url,
      model: endpoint.model,
      key_last4: last4(getSecret(store, accountId, "llm", endpoint.name)),
      is_default: Boolean(endpoint.is_default),
    })),
    vendor_credentials: secrets
      .filter((secret) => secret.kind === "vendor")
      .map((secret) => ({ field: secret.name, vendor: vendorOfField(secret.name), last4: secret.last4 })),
    custom_keys: secrets
      .filter((secret) => secret.kind === "custom")
      .map((secret) => ({ name: secret.name, last4: secret.last4 })),
    created_at: account.created_at,
  };
}

/** Field names are `<provider>_<...>`, optionally after `openbb_`. */
function vendorOfField(field: string): string {
  return field.toLowerCase().replace(/^openbb_/, "").split("_")[0]!;
}
