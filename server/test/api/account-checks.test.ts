import assert from "node:assert/strict";
import { test } from "node:test";
import { listKeyVendors, testConnection } from "../../src/api/account-checks.ts";
import { setSecret, upsertLlmEndpoint } from "../../src/storage/control-secrets.ts";
import { openControlStore } from "../../src/storage/control.ts";
import { addAccount, engine, tempDir } from "./fixtures.ts";

/** A new control database with one account. */
function store() {
  const control = openControlStore(tempDir());
  return { control, id: addAccount(control).id };
}

test("the broker test uses the saved keys and address", async () => {
  const { control, id } = store();
  let used: unknown;
  /** A fake broker that remembers the credentials it got. */
  const createBroker = (credentials: unknown) => {
    used = credentials;
    return { getAccount: async () => ({ equity: 1, cash: 1, buying_power: 1 }) };
  };
  assert.deepEqual(await testConnection(control, id, "broker", { createBroker }), {
    ok: true,
    detail: "Broker account reached",
  });
  assert.deepEqual(used, { apiKey: "AK1-broker-key", secretKey: "SK1-broker-secret", tradingUrl: "https://broker.example" });
  /** A fake broker that refuses the key. */
  const failing = () => ({ getAccount: () => Promise.reject(new Error("HTTP 401")) });
  const failed = await testConnection(control, id, "broker", { createBroker: failing });
  assert.deepEqual(failed, { ok: false, detail: "Broker unreachable: HTTP 401" });
});

test("the LLM test asks /models, follows no redirect and never repeats the key", async () => {
  const { control, id } = store();
  const seen: [string, RequestInit][] = [];
  /** A fake `fetch` that answers with this status and records the request. */
  const answer = (status: number) => (async (url: any, init: any) => {
    seen.push([String(url), init]);
    return new Response(null, { status });
  }) as typeof fetch;
  assert.equal((await testConnection(control, id, "llm:openrouter", { fetch: answer(200) })).ok, true);
  assert.equal(seen[0]![0], "https://openrouter.ai/api/v1/models");
  assert.equal(seen[0]![1].redirect, "manual");
  assert.equal((await testConnection(control, id, "llm:openrouter", { fetch: answer(302) })).detail, "LLM endpoint HTTP 302");
  const throwing = (async () => {
    throw new TypeError('Headers.append: "Bearer LK1-llm-key" is an invalid header value.');
  }) as typeof fetch;
  const failed = await testConnection(control, id, "llm:openrouter", { fetch: throwing });
  assert.deepEqual(failed, { ok: false, detail: "LLM endpoint unreachable: TypeError" });
  assert.equal((await testConnection(control, id, "llm:other")).detail, "LLM endpoint 'other' not found");
});

test("the vendor test looks at the key of that vendor", async () => {
  const { control, id } = store();
  setSecret(control, id, "vendor", "fred_api_key", "vendor-key");
  assert.equal((await testConnection(control, id, "vendor:fred")).ok, true);
  assert.equal((await testConnection(control, id, "vendor:bea")).ok, false);
  assert.equal((await testConnection(control, id, "nope")).detail, "Unknown target: nope");
});

test("the vendors list and the test route", async () => {
  assert.deepEqual(listKeyVendors(), [{ vendor: "fred", fields: [{ name: "fred_api_key", required: true }], commands: 2 }]);
  const e = await engine({ running: false, checks: { fetch: (async () => new Response()) as typeof fetch } });
  const response = await e.call("/v1/accounts/acc_1/test", { method: "POST", body: { target: "llm:openrouter" } });
  assert.deepEqual(await response.json(), { ok: true, detail: "LLM endpoint reached" });
});

test("an endpoint name keeps its capital letters", async () => {
  const { control, id } = store();
  upsertLlmEndpoint(control, id, "OpenAI", "https://llm.example/v1", "model", false);
  setSecret(control, id, "llm", "OpenAI", "LK2-llm-key");
  const answering = (async () => new Response()) as typeof fetch;
  assert.equal((await testConnection(control, id, "LLM:OpenAI", { fetch: answering })).ok, true);
});
