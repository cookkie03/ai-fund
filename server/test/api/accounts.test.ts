import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { getDefaultLlmEndpoint, getSecret, listSecretLast4, listLlmEndpoints, setSecret } from "../../src/storage/control-secrets.ts";
import { getAccount, listAccounts } from "../../src/storage/control.ts";
import { BROKER_URL, engine } from "./fixtures.ts";

/** The JSON body of a response. */
const json = async (response: Response) => (await response.json()) as any;
type Engine = Awaited<ReturnType<typeof engine>>;
/** Creates an account through the API. */
const create = (e: Engine, name: string, fields: object = {}) =>
  e.call("/v1/accounts", { method: "POST", body: { name, broker_url: BROKER_URL, ...fields } });
/** The first account listed by the API. */
const first = async (e: Engine) => (await json(await e.call("/v1/accounts")))[0];

test("the list shows the contract fields and keys only by their last four characters", async () => {
  const e = await engine();
  setSecret(e.store, "acc_1", "broker", "api_key", "AK1"); // shorter than four
  const response = await e.call("/v1/accounts");
  const text = await response.text();
  for (const value of ["AK1", "SK1-broker-secret", "LK1-llm-key"]) assert.ok(!text.includes(value));
  const [account] = JSON.parse(text);
  assert.equal(account.id, "acc_1");
  assert.equal(account.broker.key_last4, "****");
  assert.equal(account.broker.secret_set, true);
  assert.equal(account.llm_endpoints[0].key_last4, "-key");
  assert.equal(account.status, "running");
  assert.equal(account.runtime_base, "/acct/acc_1");
  assert.deepEqual(account.missing, []);
  assert.equal(account.pending_restart, true); // the key changed after the start
});

test("creating: 201, duplicate name 409, bad name 422, blank keys are not saved", async () => {
  const e = await engine();
  assert.equal((await create(e, "Main")).status, 409);
  const second = await create(e, " Second ", { broker_key: "   " });
  assert.equal(second.status, 201);
  const body = await json(second);
  assert.equal(body.name, "Second");
  assert.equal(body.status, "stopped");
  assert.deepEqual(body.missing, ["broker_key", "broker_secret", "llm_endpoint"]);
  for (const name of ["a".repeat(61), "   ", ""]) assert.equal((await create(e, name)).status, 422, name);
});

test("patching changes the address, clears it, and refuses another account's name", async () => {
  const e = await engine({ accounts: ["Main", "Second"] });
  /** Sends a change to the test account. */
  const patch = (body: object) => e.call("/v1/accounts/acc_1", { method: "PATCH", body });
  assert.equal((await json(await patch({ broker_url: "https://api.alpaca.markets" }))).broker.url, "https://api.alpaca.markets");
  const cleared = await json(await patch({ broker_url: "" }));
  assert.equal(cleared.broker.url, null);
  assert.ok(cleared.missing.includes("broker_url"));
  assert.equal((await patch({ name: "Second" })).status, 409);
  assert.equal((await patch({ name: "Main" })).status, 200);
  assert.equal((await e.call("/v1/accounts/acc_9", { method: "PATCH", body: {} })).status, 404);
});

test("URLs are validated before anything is saved", async () => {
  const e = await engine({ accounts: [] });
  const bad = [
    "nonsense", "ftp://broker.example", "https://", "https:/broker.example", "https://user:password@broker.example",
    "https://:password@broker.example", "http://[bad", "http://host:99999", "http://host\\@evil.example", "file:///etc/passwd",
  ];
  /** Saves an LLM endpoint with this address. */
  const put = (url: string) => e.call("/v1/accounts/acc_1/llm_endpoints/x", { method: "PUT", body: { base_url: url } });
  for (const url of bad) assert.equal((await create(e, "Main", { broker_url: url })).status, 422, url);
  assert.equal(listAccounts(e.store).length, 0);
  await create(e, "Main");
  for (const url of bad) {
    assert.equal((await e.call("/v1/accounts/acc_1", { method: "PATCH", body: { broker_url: url } })).status, 422, url);
    assert.equal((await put(url)).status, 422, url);
  }
  assert.equal(getAccount(e.store, "acc_1")!.broker_url, BROKER_URL);
  assert.equal(listLlmEndpoints(e.store, "acc_1").length, 0);
});

test("keys with a line break are refused without repeating them", async () => {
  const e = await engine({ accounts: [] });
  const bad = "sk-secret\nvalue";
  assert.equal((await create(e, "Main", { broker_key: bad })).status, 422);
  assert.equal(listAccounts(e.store).length, 0);
  await create(e, "Main");
  const requests: [string, string, object][] = [
    ["PATCH", "", { broker_key: bad }],
    ["PATCH", "", { broker_secret: "sk-secret\tvalue" }],
    ["PUT", "/llm_endpoints/x", { base_url: BROKER_URL, api_key: bad }],
    ["PUT", "/vendor_credentials/fred_api_key", { value: bad }],
    ["PUT", "/custom_keys/mine", { value: "sk-secret\u00a0value" }],
  ];
  for (const [method, path, body] of requests) {
    const response = await e.call(`/v1/accounts/acc_1${path}`, { method, body });
    assert.equal(response.status, 422, path);
    assert.ok(!(await response.text()).includes("sk-secret"));
  }
  // Nor does the answer to a wrong type repeat what was sent.
  const typed = await e.call("/v1/accounts/acc_1/custom_keys/mine", { method: "PUT", body: { value: ["sk-secret"] } });
  assert.equal(typed.status, 422);
  assert.ok(!(await typed.text()).includes("sk-secret"));
  assert.equal(listSecretLast4(e.store, "acc_1").length, 0);
});

test("changing a key asks for a restart", async () => {
  const requests: [string, string, object | undefined][] = [
    ["PATCH", "", { broker_key: "new-key" }],
    ["PATCH", "", { broker_secret: "" }],
    ["PUT", "/vendor_credentials/fred_api_key", { value: "new-key" }],
    ["DELETE", "/vendor_credentials/fred_api_key", undefined],
    ["PUT", "/custom_keys/mine", { value: "new-key" }],
  ];
  for (const [method, path, body] of requests) {
    const e = await engine();
    assert.equal((await first(e)).pending_restart, false);
    assert.equal((await e.call(`/v1/accounts/acc_1${path}`, { method, body })).status, 200);
    assert.equal((await first(e)).pending_restart, true, `${method} ${path}`);
  }
});

test("an endpoint change restarts a running account and not a stopped one", async () => {
  for (const running of [true, false]) {
    const e = await engine({ running });
    const body = { base_url: "https://new.example/v1", model: "new-model", is_default: true };
    const response = await e.call("/v1/accounts/acc_1/llm_endpoints/openrouter", { method: "PUT", body });
    assert.equal(response.status, 200);
    assert.equal(e.runtimes.length, running ? 2 : 0);
    if (running) assert.ok(e.runtimes[0]!.stopped);
  }
});

test("deleting an endpoint leaves another one as default", async () => {
  const e = await engine({ running: false });
  const body = { base_url: "http://localhost:11434/v1", api_key: "local-key" };
  await e.call("/v1/accounts/acc_1/llm_endpoints/local", { method: "PUT", body });
  assert.equal(getSecret(e.store, "acc_1", "llm", "local"), "local-key");
  assert.equal((await e.call("/v1/accounts/acc_1/llm_endpoints/openrouter", { method: "DELETE" })).status, 200);
  assert.equal(getDefaultLlmEndpoint(e.store, "acc_1")!.name, "local");
  assert.equal(getSecret(e.store, "acc_1", "llm", "openrouter"), null); // the next one with this name starts without a key
});

test("deleting needs confirm, stops the runtime, keeps the database and never reuses its folder", async () => {
  const e = await engine({ accounts: [] });
  await create(e, "Old", { broker_key: "old-key", broker_secret: "old-secret" });
  await e.call("/v1/accounts/acc_1/llm_endpoints/x", { method: "PUT", body: { base_url: BROKER_URL } });
  await e.supervisor.restart("acc_1");
  const dbPath = getAccount(e.store, "acc_1")!.db_path;
  assert.equal((await e.call("/v1/accounts/acc_1", { method: "DELETE" })).status, 422);
  const response = await e.call("/v1/accounts/acc_1?confirm=true", { method: "DELETE" });
  assert.deepEqual(await json(response), { ok: true });
  assert.ok(e.runtimes[0]!.stopped);
  assert.equal(e.supervisor.firstRunning(), null);
  assert.equal(getAccount(e.store, "acc_1"), null);
  assert.ok(existsSync(dbPath.replace(/\/office\.db$/, "")));
  await create(e, "New");
  assert.notEqual(listAccounts(e.store)[0]!.db_path, dbPath);
});

test("vendor and custom keys: stored, shown by last four, removed; names are checked", async () => {
  const e = await engine({ running: false });
  /** Saves a secret value for the test account. */
  const put = (path: string, value: string) => e.call(`/v1/accounts/acc_1/${path}`, { method: "PUT", body: { value } });
  const stored = await json(await put("custom_keys/my_key1", "SUPER-CUSTOM-KEY-1234"));
  assert.deepEqual(stored.custom_keys, [{ name: "my_key1", last4: "1234" }]);
  assert.ok(!JSON.stringify(stored).includes("SUPER-CUSTOM"));
  for (const name of ["1bad", "a".repeat(65), "has-dash"]) assert.equal((await put(`custom_keys/${name}`, "x")).status, 422, name);
  for (const name of ["ALPACA_FOO", "llm_bar", "OpenBb_baz", "ai_fund_y"]) {
    assert.equal((await put(`custom_keys/${name}`, "x")).status, 409, name);
  }
  assert.equal((await put("custom_keys/ok_name", "  ")).status, 422);
  assert.equal((await put("vendor_credentials/fred_api_key", "")).status, 422);
  const vendor = await json(await put("vendor_credentials/fred_api_key", "fred-9999"));
  assert.deepEqual(vendor.vendor_credentials, [{ field: "fred_api_key", vendor: "fred", last4: "9999" }]);
  const removed = await json(await e.call("/v1/accounts/acc_1/custom_keys/my_key1", { method: "DELETE" }));
  assert.deepEqual(removed.custom_keys, []);
});

test("restart answers with the account, 404 when unknown", async () => {
  const e = await engine();
  const response = await e.call("/v1/accounts/acc_1/restart", { method: "POST" });
  assert.equal((await json(response)).status, "running");
  assert.equal(e.runtimes.length, 2);
  assert.equal((await e.call("/v1/accounts/acc_9/restart", { method: "POST" })).status, 404);
});
