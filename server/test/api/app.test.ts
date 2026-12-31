import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { engine, tempDir } from "./fixtures.ts";

test("healthz is public and there is no public schema", async () => {
  const e = await engine();
  assert.deepEqual(await (await e.anonymous("/healthz")).json(), { ok: "true" });
  for (const path of ["/openapi.json", "/docs", "/redoc"]) assert.equal((await e.call(path)).status, 404, path);
});

test("the cockpit is served with index.html for its pages and never shadows the API", async () => {
  const outside = tempDir();
  writeFileSync(join(outside, "secret"), "outside");
  const dist = join(outside, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html>cockpit</html>");
  writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");
  symlinkSync(join(outside, "secret"), join(dist, "link"));
  const e = await engine({ frontendDir: dist });
  /** The text of a page asked without logging in. */
  const text = async (path: string) => (await e.anonymous(path)).text();

  const index = await e.anonymous("/");
  assert.equal(await index.text(), "<html>cockpit</html>");
  assert.equal(index.headers.get("cache-control"), "no-cache");
  assert.equal(await text("/settings/accounts"), "<html>cockpit</html>");
  const script = await e.anonymous("/assets/app.js");
  assert.match(script.headers.get("content-type")!, /javascript/);
  assert.equal(await script.text(), "console.log(1)");
  const escapes = ["/../secret", "/%2e%2e%2fsecret", "/..%2Fsecret", "/assets/..%2f..%2fsecret", "/link", "/%00", "/%zz"];
  for (const path of escapes) assert.equal(await text(path), "<html>cockpit</html>", path);
  assert.equal((await e.anonymous("/v1/health")).status, 401);
  assert.equal((await e.call("/v1/nope")).status, 404);
  assert.equal((await e.call("/acct/acc_1/nope")).status, 404);
  assert.match((await e.call("/v1/accounts")).headers.get("content-type")!, /json/);
});

test("account routes answer under /v1 and /acct/{id}/v1, with 503 when the account is not running", async () => {
  const e = await engine({ accounts: ["Main", "Second"] });
  /** The account label that a path answers with. */
  const label = async (path: string) => ((await (await e.call(path)).json()) as any).account_label;
  assert.equal(await label("/v1/health"), "Main");
  assert.equal(await label("/acct/acc_2/v1/health"), "Second");
  const unknown = await e.call("/acct/acc_999/v1/health");
  assert.equal(unknown.status, 503);
  assert.deepEqual(await unknown.json(), { detail: "Account acc_999 not running" });
  await e.supervisor.stopAll();
  const none = await e.call("/v1/health");
  assert.equal(none.status, 503);
  assert.deepEqual(await none.json(), { detail: "No account running" });
});

test("a body that is too large or not JSON is a 4xx", async () => {
  const e = await engine();
  const big = `{"name":"${"a".repeat(2_000_000)}"}`;
  const response = await e.call("/v1/accounts", { method: "POST", body: big });
  assert.equal(response.status, 413);
  for (const body of ["{", "", "[1]", "null", `{"name":${"[".repeat(100_000)}`]) {
    assert.equal((await e.call("/v1/accounts", { method: "POST", body })).status, 422, body.slice(0, 20));
  }
});
