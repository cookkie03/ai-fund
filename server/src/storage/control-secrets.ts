/** Encrypted per-account secrets and the LLM endpoints that use them. */
import { toIso } from "../clock.ts";
import { logger } from "../log.ts";
import type { ControlStore } from "./control.ts";
import { decryptSecret, encryptSecret, last4 } from "./secret-crypto.ts";

const log = logger("storage.control-secrets");

export type SecretKind = "broker" | "llm" | "vendor" | "custom";
export type LlmEndpoint = { name: string; base_url: string; model: string; is_default: number };

// The running account keeps the old connection settings until it restarts.
const BUMP = "UPDATE accounts SET config_version = config_version + 1 WHERE id = ?";

/** Encrypts and stores a secret; only its last four characters come back. */
export function setSecret(store: ControlStore, accountId: string, kind: SecretKind, name: string, value: string) {
  const clean = value.trim();
  if (!clean) throw new Error("Secret value cannot be empty");
  const encrypted = encryptSecret(clean, store.dataDir);
  store.db.transaction(() => {
    store.db.run(
      `INSERT INTO account_secrets (account_id, kind, name, value_encrypted, updated_ts)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id, kind, name) DO UPDATE SET
         value_encrypted = excluded.value_encrypted,
         updated_ts = excluded.updated_ts`,
      accountId, kind, name, encrypted, toIso(new Date()),
    );
    store.db.run(BUMP, accountId);
  });
  return { name, last4: last4(clean) };
}

/** The secret itself, for internal use only: never log or return it to a client. */
export function getSecret(store: ControlStore, accountId: string, kind: SecretKind, name: string): string | null {
  const row = store.db.get(
    "SELECT value_encrypted FROM account_secrets WHERE account_id = ? AND kind = ? AND name = ?",
    accountId, kind, name,
  );
  return row ? decryptSecret(row.value_encrypted, store.dataDir) : null;
}

/** Removes a secret. */
export function deleteSecret(store: ControlStore, accountId: string, kind: SecretKind, name: string): void {
  store.db.transaction(() => {
    store.db.run("DELETE FROM account_secrets WHERE account_id = ? AND kind = ? AND name = ?", accountId, kind, name);
    store.db.run(BUMP, accountId);
  });
}

/** Every secret of an account without its value; `last4` is null when it cannot be decrypted. */
export function listSecretLast4(store: ControlStore, accountId: string) {
  const rows = store.db.all(
    "SELECT kind, name, value_encrypted, updated_ts FROM account_secrets WHERE account_id = ? ORDER BY kind, name",
    accountId,
  );
  return rows.map((row) => {
    let shown: string | null = null;
    try {
      shown = last4(decryptSecret(row.value_encrypted, store.dataDir));
    } catch (error) {
      log.warning("Stored secret undecryptable", error);
    }
    return {
      kind: row.kind as SecretKind,
      name: row.name as string,
      set: true,
      last4: shown,
      updated_ts: row.updated_ts as string,
    };
  });
}

/** Adds or changes an LLM endpoint; an account with endpoints always has one default. */
export function upsertLlmEndpoint(
  store: ControlStore,
  accountId: string,
  name: string,
  baseUrl: string,
  model: string,
  isDefault = false,
): void {
  store.db.transaction(() => {
    if (!store.db.get("SELECT 1 FROM accounts WHERE id = ?", accountId)) {
      throw new Error(`Unknown account: '${accountId}'`);
    }
    if (isDefault) store.db.run("UPDATE llm_endpoints SET is_default = 0 WHERE account_id = ?", accountId);
    store.db.run(
      `INSERT INTO llm_endpoints (account_id, name, base_url, model, is_default)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id, name) DO UPDATE SET
         base_url = excluded.base_url,
         model = excluded.model,
         is_default = excluded.is_default`,
      accountId, name, baseUrl, model, isDefault,
    );
    ensureDefaultEndpoint(store, accountId);
    store.db.run(BUMP, accountId);
  });
}

/** Removes an endpoint and its key; another one becomes the default if it was. */
export function deleteLlmEndpoint(store: ControlStore, accountId: string, name: string): void {
  store.db.transaction(() => {
    store.db.run("DELETE FROM llm_endpoints WHERE account_id = ? AND name = ?", accountId, name);
    store.db.run("DELETE FROM account_secrets WHERE account_id = ? AND kind = 'llm' AND name = ?", accountId, name);
    ensureDefaultEndpoint(store, accountId);
    store.db.run(BUMP, accountId);
  });
}

/** The endpoints of an account, the default one first. */
export function listLlmEndpoints(store: ControlStore, accountId: string): LlmEndpoint[] {
  return store.db.all<LlmEndpoint>(
    "SELECT name, base_url, model, is_default FROM llm_endpoints WHERE account_id = ? ORDER BY is_default DESC, name",
    accountId,
  );
}

/** The default endpoint of an account, or null. */
export function getDefaultLlmEndpoint(store: ControlStore, accountId: string): LlmEndpoint | null {
  const sql = "SELECT name, base_url, model, is_default FROM llm_endpoints WHERE account_id = ? AND is_default = 1 LIMIT 1";
  return store.db.get<LlmEndpoint>(sql, accountId) ?? null;
}

/** Makes one of the account's LLM endpoints the default when none is. */
function ensureDefaultEndpoint(store: ControlStore, accountId: string): void {
  if (getDefaultLlmEndpoint(store, accountId)) return;
  const other = store.db.get("SELECT name FROM llm_endpoints WHERE account_id = ? LIMIT 1", accountId);
  if (other) {
    store.db.run("UPDATE llm_endpoints SET is_default = 1 WHERE account_id = ? AND name = ?", accountId, other.name);
  }
}
