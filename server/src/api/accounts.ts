/** `/v1/accounts`: accounts, their LLM endpoints, vendor keys, custom keys, restart and connection test. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { missingForAccount, type Supervisor } from "../runtime/supervisor.ts";
import { deleteLlmEndpoint, deleteSecret, setSecret, upsertLlmEndpoint } from "../storage/control-secrets.ts";
import {
  accountDbPath, accountSnapshot, createAccount, deleteAccount, getAccount, getAccountByName, listAccounts,
  nextAccountId, updateAccount, type AccountRow, type ControlStore,
} from "../storage/control.ts";
import { listKeyVendors, testConnection, type CheckOptions } from "./account-checks.ts";
import { fail, readInput, type AuthEnv } from "./auth.ts";

export type AccountsDeps = { controlStore: ControlStore; supervisor: Supervisor; checks?: CheckOptions };

const name = z.string().min(1).max(60);
const optional = z.string().nullish();
const createBody = z.object({ name, broker_url: optional, broker_key: optional, broker_secret: optional });
const patchBody = createBody.extend({ name: name.nullish() });
const llmBody = z.object({ base_url: z.string(), api_key: optional, model: optional, is_default: z.boolean().nullish() });
const valueBody = z.object({ value: z.string() });
const testBody = z.object({ target: z.string() });

// Names the account environment already uses.
const RESERVED_KEY_PREFIXES = ["ALPACA_", "LLM_", "AI_FUND_", "OPENBB_"];
const CUSTOM_KEY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The trimmed web address, for example `https://openrouter.ai/api/v1`; anything else is a 422. */
function checkedUrl(value: string): string {
  const url = value.trim();
  // No "@" before the path: a user or password in the URL would be shown in the cockpit.
  if (!/^https?:\/\/[^\s/?#@\\]+([/?#]\S*)?$/i.test(url) || !URL.canParse(url) || /[\p{Cc}]/u.test(url)) {
    throw fail(422, "URL must look like https://host/path, without user or password");
  }
  return url;
}

/** Refuses a key with a line break or a tab: HTTP libraries print the whole key in that error. */
function checkKey(value: string | null | undefined): void {
  if (value && /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u.test(value.trim())) {
    throw fail(422, "Keys cannot contain line breaks or tabs");
  }
}

/** The custom key name without outer spaces; throws 422 if invalid, 409 if the prefix is reserved. */
function customKeyName(raw: string): string {
  const key = raw.trim();
  if (!CUSTOM_KEY_NAME.test(key)) throw fail(422, "Invalid custom key name");
  if (RESERVED_KEY_PREFIXES.some((prefix) => key.toUpperCase().startsWith(prefix))) {
    throw fail(409, `Custom key name reserved: ${key}`);
  }
  return key;
}

/** The account as the cockpit shows it: saved configuration plus running status. */
function accountStatus(store: ControlStore, supervisor: Supervisor, account: AccountRow) {
  const state = supervisor.get(account.id)!;
  // What is missing now, not what was missing at the last start.
  const missing = missingForAccount(store, account);
  return {
    ...accountSnapshot(store, account.id)!,
    missing,
    status: state.status,
    status_detail: state.status_detail,
    pending_restart: supervisor.pendingRestart(account.id) || (state.status !== "running" && missing.length === 0),
    runtime_base: `/acct/${account.id}`,
  };
}

/** What the account routes answer and take: the cockpit uses these types. */
export type Account = ReturnType<typeof accountStatus>;
export type NewAccount = z.input<typeof createBody>;
export type AccountChanges = z.input<typeof patchBody>;
export type EndpointInput = z.input<typeof llmBody>;

/** The account management routes; every answer shows keys only by their last four characters. */
export function accountRoutes({ controlStore: store, supervisor, checks }: AccountsDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  /** The account with this id; throws 404 when there is none. */
  function knownAccount(accountId: string) {
    const account = getAccount(store, accountId);
    if (!account) throw fail(404, `Unknown account: '${accountId}'`);
    return account;
  }

  /** The account as the cockpit shows it; throws 404 when there is none. */
  const status = (accountId: string) => accountStatus(store, supervisor, knownAccount(accountId));

  /** A key is saved trimmed; an empty one removes the saved one. */
  function saveBrokerKey(accountId: string, field: "api_key" | "secret_key", value: string | null | undefined) {
    if (value == null) return;
    if (value.trim()) setSecret(store, accountId, "broker", field, value);
    else deleteSecret(store, accountId, "broker", field);
  }

  app.get("/", (c) => {
    const accounts = listAccounts(store).map((account) => status(account.id));
    // External agents must not know which kind of account it is.
    if (c.get("readOnly")) for (const account of accounts) account.broker.url = null;
    return c.json(accounts);
  });

  app.post("/", async (c) => {
    const body = await readInput(c, createBody);
    const accountName = body.name.trim();
    if (!accountName) throw fail(422, "name is required");
    if (getAccountByName(store, accountName)) throw fail(409, `Account name already exists: '${accountName}'`);
    const brokerUrl = body.broker_url ? checkedUrl(body.broker_url) : null;
    checkKey(body.broker_key);
    checkKey(body.broker_secret);
    const account = store.db.transaction(() => {
      const dbPath = accountDbPath(nextAccountId(store), store.dataDir);
      const created = createAccount(store, accountName, "alpaca", brokerUrl, dbPath);
      if (body.broker_key?.trim()) setSecret(store, created.id, "broker", "api_key", body.broker_key);
      if (body.broker_secret?.trim()) setSecret(store, created.id, "broker", "secret_key", body.broker_secret);
      return created;
    });
    // The folder marks the id as used, also after the account is deleted.
    mkdirSync(dirname(account.db_path), { recursive: true });
    return c.json(status(account.id), 201);
  });

  app.get("/vendors", (c) => c.json(listKeyVendors()));

  app.patch("/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readInput(c, patchBody);
    knownAccount(id);
    checkKey(body.broker_key);
    checkKey(body.broker_secret);
    const changes: { name?: string; broker_url?: string } = {};
    if (body.name != null) {
      changes.name = body.name.trim();
      if (!changes.name) throw fail(422, "name is required");
      const other = getAccountByName(store, changes.name);
      if (other && other.id !== id) throw fail(409, `Account name already exists: '${changes.name}'`);
    }
    if (body.broker_url != null) changes.broker_url = body.broker_url ? checkedUrl(body.broker_url) : "";
    if (Object.keys(changes).length > 0) updateAccount(store, id, changes);
    saveBrokerKey(id, "api_key", body.broker_key);
    saveBrokerKey(id, "secret_key", body.broker_secret);
    return c.json(status(id));
  });

  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    const confirm = (c.req.query("confirm") ?? "").toLowerCase();
    if (!["true", "1", "yes", "on"].includes(confirm)) throw fail(422, "confirm=true is required to delete an account");
    knownAccount(id);
    await supervisor.stop(id, () => deleteAccount(store, id));
    return c.json({ ok: true });
  });

  app.put("/:id/llm_endpoints/:name", async (c) => {
    const id = c.req.param("id");
    const body = await readInput(c, llmBody);
    knownAccount(id);
    const endpoint = c.req.param("name").trim();
    if (!endpoint) throw fail(422, "LLM endpoint name is required");
    const baseUrl = checkedUrl(body.base_url);
    checkKey(body.api_key);
    upsertLlmEndpoint(store, id, endpoint, baseUrl, body.model ?? "", body.is_default === true);
    if (body.api_key?.trim()) setSecret(store, id, "llm", endpoint, body.api_key);
    await supervisor.restartIfRunning(id);
    return c.json(status(id));
  });

  app.delete("/:id/llm_endpoints/:name", async (c) => {
    const id = c.req.param("id");
    knownAccount(id);
    deleteLlmEndpoint(store, id, c.req.param("name"));
    await supervisor.restartIfRunning(id);
    return c.json(status(id));
  });

  app.put("/:id/vendor_credentials/:field", async (c) => {
    const id = c.req.param("id");
    const { value } = await readInput(c, valueBody);
    knownAccount(id);
    const field = c.req.param("field").trim();
    if (!field) throw fail(422, "vendor field is required");
    if (!value.trim()) throw fail(422, "credential value cannot be empty");
    checkKey(value);
    setSecret(store, id, "vendor", field, value);
    return c.json(status(id));
  });

  app.delete("/:id/vendor_credentials/:field", (c) => {
    const id = c.req.param("id");
    knownAccount(id);
    deleteSecret(store, id, "vendor", c.req.param("field"));
    return c.json(status(id));
  });

  app.put("/:id/custom_keys/:name", async (c) => {
    const id = c.req.param("id");
    const { value } = await readInput(c, valueBody);
    knownAccount(id);
    const key = customKeyName(c.req.param("name"));
    if (!value.trim()) throw fail(422, "custom key value cannot be empty");
    checkKey(value);
    setSecret(store, id, "custom", key, value);
    return c.json(status(id));
  });

  app.delete("/:id/custom_keys/:name", (c) => {
    const id = c.req.param("id");
    knownAccount(id);
    deleteSecret(store, id, "custom", customKeyName(c.req.param("name")));
    return c.json(status(id));
  });

  app.post("/:id/restart", async (c) => {
    const id = c.req.param("id");
    knownAccount(id);
    await supervisor.restart(id);
    return c.json(status(id));
  });

  app.post("/:id/test", async (c) => {
    const id = c.req.param("id");
    const { target } = await readInput(c, testBody);
    knownAccount(id);
    return c.json(await testConnection(store, id, target, checks));
  });

  return app;
}
