import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as control from "../../src/storage/control.ts";
import * as secrets from "../../src/storage/control-secrets.ts";

/** A new control database in a temporary folder. */
const open = () => control.openControlStore(mkdtempSync(join(tmpdir(), "ai-fund-")));
/** Creates a test account. */
const add = (store: control.ControlStore, name: string) =>
  control.createAccount(store, name, "alpaca", "https://paper-api.alpaca.markets", control.accountDbPath("acc_1", store.dataDir));

test("secrets are encrypted at rest and only the last four are shown", () => {
  const store = open();
  const account = add(store, "Main");
  secrets.setSecret(store, account.id, "broker", "api_key", "SUPER-SECRET-KEY-1234");
  const saved = secrets.setSecret(store, account.id, "custom", "my_key", "  SUPER-CUSTOM-KEY-5678  ");
  assert.deepEqual(saved, { name: "my_key", last4: "5678" });
  const raw = readFileSync(join(store.dataDir, "control.db"));
  assert.equal(raw.includes("SUPER-SECRET-KEY-1234"), false);
  assert.equal(raw.includes("SUPER-CUSTOM-KEY-5678"), false);
  assert.equal(statSync(join(store.dataDir, "control.db")).mode & 0o777, 0o600);
  assert.equal(secrets.getSecret(store, account.id, "broker", "api_key"), "SUPER-SECRET-KEY-1234");
  assert.equal(secrets.getSecret(store, account.id, "custom", "my_key"), "SUPER-CUSTOM-KEY-5678");
  assert.equal(secrets.getSecret(store, account.id, "broker", "other"), null);
  assert.deepEqual(secrets.listSecretLast4(store, account.id).map((s) => [s.kind, s.name, s.last4]), [
    ["broker", "api_key", "1234"],
    ["custom", "my_key", "5678"],
  ]);
  assert.throws(() => secrets.setSecret(store, account.id, "custom", "x", "   "), /cannot be empty/);
  secrets.deleteSecret(store, account.id, "custom", "my_key");
  assert.equal(secrets.getSecret(store, account.id, "custom", "my_key"), null);
});

test("an undecryptable secret is listed without its end and cannot be read", () => {
  const store = open();
  const account = add(store, "Main");
  secrets.setSecret(store, account.id, "broker", "api_key", "KEY-1234");
  store.db.run("UPDATE account_secrets SET value_encrypted = ?", Buffer.from("broken"));
  assert.equal(secrets.listSecretLast4(store, account.id)[0]!.last4, null);
  assert.throws(() => secrets.getSecret(store, account.id, "broker", "api_key"));
});

test("account names are unique and changes bump the version", () => {
  const store = open();
  let account = add(store, "Uno");
  assert.equal(account.id, "acc_1");
  assert.equal(account.config_version, 0);
  assert.throws(() => add(store, "Uno"), /already exists/);
  const second = add(store, "Due");
  assert.throws(() => control.updateAccount(store, second.id, { name: "Uno" }), /already exists/);
  assert.throws(() => control.updateAccount(store, "acc_9", { name: "x" }), /Unknown account/);
  account = control.updateAccount(store, account.id, { name: "One" });
  assert.equal(control.getAccountByName(store, "Uno"), null);
  assert.equal(control.getAccountByName(store, "One")?.config_version, 1);
  assert.equal(control.updateAccount(store, account.id, { broker_url: "" }).broker_url, null);
  assert.equal(control.updateAccount(store, account.id, {}).config_version, 2);
  control.bumpConfigVersion(store, account.id);
  assert.equal(control.getAccount(store, account.id)?.config_version, 3);
  assert.throws(() => control.bumpConfigVersion(store, "acc_9"), /Unknown account/);
});

test("a new account never takes the folder of a deleted one", () => {
  const store = open();
  const account = add(store, "Uno");
  mkdirSync(join(store.dataDir, "accounts", "acc_2"), { recursive: true });
  control.deleteAccount(store, account.id);
  assert.deepEqual(control.listAccounts(store), []);
  assert.equal(control.nextAccountId(store), "acc_1");
  add(store, "Due");
  assert.equal(control.nextAccountId(store), "acc_3");
});

test("every connection change bumps the version and keeps one default endpoint", () => {
  const store = open();
  const { id } = add(store, "Llm");
  const changes = [
    () => secrets.upsertLlmEndpoint(store, id, "openrouter", "https://openrouter.ai/api/v1", "free", true),
    () => secrets.upsertLlmEndpoint(store, id, "local", "http://localhost:11434/v1", "llama3"),
    () => secrets.setSecret(store, id, "llm", "openrouter", "LLM-KEY"),
    () => secrets.deleteLlmEndpoint(store, id, "openrouter"),
    () => secrets.upsertLlmEndpoint(store, id, "other", "https://other.example/v1", "m", true),
    () => secrets.setSecret(store, id, "vendor", "fmp_api_key", "VENDOR-KEY"),
    () => secrets.deleteSecret(store, id, "vendor", "fmp_api_key"),
  ];
  changes.forEach((change, index) => {
    change();
    assert.equal(control.getAccount(store, id)?.config_version, index + 1);
    assert.equal(secrets.listLlmEndpoints(store, id).filter((e) => e.is_default).length, 1);
  });
  assert.equal(secrets.getDefaultLlmEndpoint(store, id)?.name, "other");
  secrets.deleteLlmEndpoint(store, id, "other");
  assert.equal(secrets.getDefaultLlmEndpoint(store, id)?.name, "local");
  assert.throws(() => secrets.upsertLlmEndpoint(store, "acc_9", "x", "u", "m"), /Unknown account/);
});

test("the first endpoint becomes the default even when not asked", () => {
  const store = open();
  const { id } = add(store, "Llm");
  secrets.upsertLlmEndpoint(store, id, "local", "http://localhost/v1", "m");
  assert.equal(secrets.getDefaultLlmEndpoint(store, id)?.name, "local");
});

test("the snapshot shows no secret value", () => {
  const store = open();
  const { id } = add(store, "Main");
  secrets.setSecret(store, id, "broker", "api_key", "AK-123456");
  secrets.setSecret(store, id, "broker", "secret_key", "SECRET-VALUE");
  secrets.upsertLlmEndpoint(store, id, "router", "https://r.example/v1", "m", true);
  secrets.setSecret(store, id, "llm", "router", "LLM-9999");
  secrets.setSecret(store, id, "vendor", "openbb_fmp_api_key", "VENDOR-7777");
  secrets.setSecret(store, id, "custom", "MY_KEY", "CUSTOM-8888");
  const snapshot = control.accountSnapshot(store, id)!;
  assert.deepEqual(snapshot.broker, { kind: "alpaca", url: "https://paper-api.alpaca.markets", key_last4: "3456", secret_set: true });
  assert.equal(snapshot.llm_endpoints[0]!.key_last4, "9999");
  assert.deepEqual(snapshot.vendor_credentials, [{ field: "openbb_fmp_api_key", vendor: "fmp", last4: "7777" }]);
  assert.deepEqual(snapshot.custom_keys, [{ name: "MY_KEY", last4: "8888" }]);
  assert.doesNotMatch(JSON.stringify(snapshot), /AK-123456|SECRET-VALUE|LLM-9999|VENDOR-7777|CUSTOM-8888/);
  assert.equal(control.accountSnapshot(store, "acc_9"), null);
});

test("a new account never inherits the keys of a deleted one", () => {
  const store = open();
  const old = add(store, "Old");
  secrets.setSecret(store, old.id, "broker", "api_key", "old-test-key");
  secrets.upsertLlmEndpoint(store, old.id, "llm", "https://llm.example/v1", "m", true);
  control.deleteAccount(store, old.id);
  assert.equal(secrets.getSecret(store, old.id, "broker", "api_key"), null);
  assert.deepEqual(secrets.listLlmEndpoints(store, old.id), []);

  // Installations that deleted an account before this rule still hold its rows.
  secrets.setSecret(store, old.id, "broker", "api_key", "old-test-key");
  const fresh = add(store, "New");
  assert.notEqual(fresh.id, old.id);
  assert.equal(secrets.getSecret(store, fresh.id, "broker", "api_key"), null);
});
