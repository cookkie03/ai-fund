import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createSession, getUserId, hasPassword, LOGIN_FAILURE_LIMIT, SESSION_COOKIE_NAME } from "../../src/storage/auth.ts";
import { engine, PASSWORD, tempDir } from "./fixtures.ts";

/** The JSON body of a response. */
const json = async (response: Response) => (await response.json()) as any;
/** The session cookie set by a response. */
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

/** Does the first setup and returns the session cookie. */
async function setUp(e: Awaited<ReturnType<typeof engine>>, headers: Record<string, string> = {}) {
  const response = await e.anonymous("/v1/auth/setup", { method: "POST", body: { password: PASSWORD }, headers });
  assert.equal(response.status, 200);
  return response;
}

test("first run asks for a setup, then the session cookie opens the API", async () => {
  const e = await engine();
  assert.deepEqual(await json(await e.anonymous("/v1/auth/status")), { setup_required: true, authenticated: false });
  assert.equal((await e.anonymous("/v1/health")).status, 401);
  for (const body of [{ password: "short" }, {}, { password: 12345678901 }, "{"]) {
    assert.equal((await e.anonymous("/v1/auth/setup", { method: "POST", body })).status, 422);
  }
  const response = await setUp(e);
  const cookie = response.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Max-Age=2592000/);
  assert.doesNotMatch(cookie, /Secure/);
  const headers = { cookie: cookieOf(response) };
  assert.deepEqual(await json(await e.anonymous("/v1/auth/status", { headers })), {
    setup_required: false,
    authenticated: true,
  });
  const health = await e.anonymous("/v1/health", { headers });
  assert.equal(health.status, 200);
  assert.match(health.headers.get("set-cookie")!, /ta_session=.*HttpOnly/); // sliding expiry
  const raw = readFileSync(join(e.dir, "control.db"));
  assert.ok(!raw.includes(headers.cookie.split("=")[1]!), "sessions are stored hashed");
  assert.equal((await e.anonymous("/v1/auth/setup", { method: "POST", body: { password: "another password" } })).status, 409);
});

test("the cookie is Secure behind an HTTPS proxy", async () => {
  const response = await setUp(await engine(), { "x-forwarded-proto": "https" });
  assert.match(response.headers.get("set-cookie")!, /Secure/);
});

test("login, logout and a stolen or expired cookie", async () => {
  const e = await engine();
  await setUp(e);
  assert.equal((await e.anonymous("/v1/read/settings")).status, 401);
  /** Tries to log in with this password. */
  const login = (password: string) => e.anonymous("/v1/auth/login", { method: "POST", body: { password } });
  assert.equal((await login("wrong password")).status, 401);
  const headers = { cookie: cookieOf(await login(PASSWORD)) };
  assert.equal((await e.anonymous("/v1/read/settings", { headers })).status, 200);
  const logout = await e.anonymous("/v1/auth/logout", { method: "POST", headers });
  assert.match(logout.headers.get("set-cookie")!, /ta_session=;.*Max-Age=0/);
  assert.equal((await e.anonymous("/v1/read/settings", { headers })).status, 401);
  const expired = createSession(e.authStore, getUserId(e.authStore)!, -1);
  const old = { cookie: `${SESSION_COOKIE_NAME}=${expired}` };
  assert.equal((await e.anonymous("/v1/health", { headers: old })).status, 401);
});

test("login attempts are limited, also when sent at once", async () => {
  const e = await engine();
  await setUp(e);
  // Each test address is its own bucket: the counter is in memory, one per process.
  const login = (address: string, password: string) =>
    e.app.request(
      "/v1/auth/login",
      { method: "POST", body: JSON.stringify({ password }) },
      { incoming: { socket: { remoteAddress: address } } },
    );
  const attempts = await Promise.all(Array.from({ length: 12 }, () => login("10.0.0.1", "wrong password")));
  const statuses = attempts.map((response) => response.status).sort();
  assert.deepEqual(statuses, [...Array(LOGIN_FAILURE_LIMIT).fill(401), ...Array(12 - LOGIN_FAILURE_LIMIT).fill(429)]);
  assert.equal((await login("10.0.0.1", PASSWORD)).status, 429);
  assert.equal((await login("10.0.0.2", PASSWORD)).status, 200);
});

test("requests from another website are refused", async () => {
  const e = await engine();
  const headers = { cookie: cookieOf(await setUp(e)) };
  for (const origin of ["https://evil.example", "http://localhost:9999", "null", "http://localhost@evil.example"]) {
    const response = await e.anonymous("/v1/auth/logout", { method: "POST", headers: { ...headers, origin } });
    assert.equal(response.status, 403, origin);
    assert.deepEqual(await json(response), { detail: "Request from another website refused" });
  }
  const body = { password: PASSWORD };
  const evil = { origin: "https://evil.example" };
  assert.equal((await e.call("/v1/accounts", { method: "POST", body, headers: evil })).status, 403);
  assert.equal((await e.anonymous("/v1/health", { headers })).status, 200); // still logged in
  const own = { ...headers, origin: "http://localhost" };
  assert.equal((await e.anonymous("/v1/auth/logout", { method: "POST", headers: own })).status, 200);
});

test("the token files are private, kept across restarts, and an empty one is replaced", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "internal-token"), "");
  const first = await engine({ dir });
  assert.ok(first.token);
  assert.notEqual(first.token, first.readOnlyToken);
  for (const file of ["internal-token", "read-only-token", "control.db"]) {
    assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600, file);
  }
  const second = await engine({ dir, accounts: [] });
  assert.equal(second.token, first.token);
  assert.equal(second.readOnlyToken, first.readOnlyToken);
  assert.equal((await second.call("/v1/health")).status, 200);
});

test("a reset-password file removes the password and the sessions at startup", async () => {
  const e = await engine();
  const headers = { cookie: cookieOf(await setUp(e)) };
  writeFileSync(join(e.dir, "reset-password"), "");
  const restarted = await engine({ dir: e.dir, accounts: [] });
  assert.ok(!existsSync(join(e.dir, "reset-password")));
  assert.ok(!hasPassword(restarted.authStore));
  assert.equal((await restarted.anonymous("/v1/health", { headers })).status, 401);
});

test("every route refuses a missing or unknown credential; the read-only token cannot write", async () => {
  const e = await engine();
  const open = new Set(["/healthz", "/v1/auth/status", "/v1/auth/setup", "/v1/auth/login", "/v1/auth/logout"]);
  const routes = e.app.routes.filter((route) => route.method !== "ALL" && route.path !== "/*" && !open.has(route.path));
  assert.ok(routes.length > 20);
  for (const route of routes) {
    const path = route.path.replace(":accountId", "acc_1").replace(/:\w+/g, "x");
    const method = route.method;
    const label = `${method} ${path}`;
    assert.equal((await e.anonymous(path, { method })).status, 401, label);
    const wrong = { authorization: "Bearer wrong" };
    assert.equal((await e.anonymous(path, { method, headers: wrong })).status, 401, label);
    if (method === "GET") continue;
    const readOnly = await e.anonymous(path, { method, headers: { authorization: `Bearer ${e.readOnlyToken}` } });
    assert.equal(readOnly.status, 403, label);
    assert.deepEqual(await json(readOnly), { detail: "This token is read-only" });
  }
  const headers = { authorization: `Bearer ${e.readOnlyToken}` };
  assert.equal((await e.anonymous("/v1/health", { method: "HEAD", headers })).status, 403);
  assert.equal((await e.anonymous("/v1/health", { headers: { authorization: "Bearer clé" } })).status, 401);
});

test("no read shows a secret, and only the full token sees the broker address", async () => {
  const e = await engine();
  const headers = { authorization: `Bearer ${e.readOnlyToken}` };
  const hidden = ["AK1-broker", "SK1-broker", "LK1-llm", "https://broker.example", e.token, e.readOnlyToken];
  for (const path of ["/v1/accounts", "/v1/accounts/vendors", "/v1/health", "/acct/acc_1/v1/health"]) {
    const response = await e.anonymous(path, { headers });
    assert.equal(response.status, 200, path);
    const text = await response.text();
    for (const value of hidden) assert.ok(!text.includes(value), `${path} shows ${value}`);
  }
  assert.equal((await json(await e.call("/v1/accounts")))[0].broker.url, "https://broker.example");
});
