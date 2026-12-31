/** Who may call the API: session cookie and tokens, refusal of other sites, login routes, request input. */
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  clearLoginFailures, createPassword, createSession, deleteSession, getUserId, hasPassword, SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS, startLoginAttempt, validateSession, verifyPassword,
} from "../storage/auth.ts";
import type { Database } from "../storage/database.ts";

export type Keys = { authStore: Database; token: string; readOnlyToken: string };
export type Credential = "token" | "read-only" | "session";
export type AuthEnv = { Variables: { readOnly: boolean } };

/** An error answered as `{"detail": message}`. */
export function fail(status: ContentfulStatusCode, message: string): HTTPException {
  return new HTTPException(status, { message });
}

/** The 422 answer for invalid input. It never repeats the values sent: they may be keys. */
export function invalidInput(issues: z.core.$ZodIssue[] | string): HTTPException {
  const detail = typeof issues === "string"
    ? issues
    : issues.map((issue) => ({ type: issue.code, loc: ["body", ...issue.path], msg: issue.message }));
  return new HTTPException(422, { res: Response.json({ detail }, { status: 422 }) });
}

/** The JSON body of a request, checked against `schema`; anything else is a 422. */
export async function readInput<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const text = await c.req.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalidInput("The request body is not valid JSON");
  }
  const result = schema.safeParse(body);
  if (!result.success) throw invalidInput(result.error.issues);
  return result.data;
}

/** Constant-time: both sides are hashed, so not even the length shows. */
function sameText(a: string, b: string): boolean {
  /** The SHA-256 fingerprint of a text. */
  const hash = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(hash(a), hash(b));
}

/** How the request proves who it is, or null. A valid session is extended. */
export function authenticate(c: Context, keys: Keys): Credential | null {
  const header = c.req.header("authorization");
  if (header?.startsWith("Bearer ")) {
    const given = header.slice("Bearer ".length).trim();
    if (sameText(given, keys.token)) return "token";
    if (sameText(given, keys.readOnlyToken)) return "read-only";
  }
  const session = getCookie(c, SESSION_COOKIE_NAME);
  return session && validateSession(keys.authStore, session) ? "session" : null;
}

/** Puts the session cookie in the response. */
function sendSessionCookie(c: Context, sessionId: string): void {
  setCookie(c, SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    sameSite: "Strict",
    secure: c.req.header("x-forwarded-proto") === "https",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
}

/** Lets through a session cookie, the internal token, or the read-only token for a GET. */
export function requireAuth(keys: Keys): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const credential = authenticate(c, keys);
    if (!credential) throw fail(401, "Authentication required");
    // The raw method: Hono runs a HEAD request as a GET.
    if (credential === "read-only" && c.req.raw.method !== "GET") throw fail(403, "This token is read-only");
    c.set("readOnly", credential === "read-only");
    await next();
    if (credential === "session") sendSessionCookie(c, getCookie(c, SESSION_COOKIE_NAME)!);
  };
}

/**
 * Refuses a change sent by a page on another address or port (CSRF). Browsers add `Origin` to every
 * request that can change something; programs do not send it.
 */
export const refuseOtherSites: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header("origin");
  if (c.req.raw.method !== "GET" && origin !== undefined) {
    const site = origin.split("//")[1]?.split(/[/?#]/)[0] ?? "";
    if (site !== c.req.header("host")) return c.json({ detail: "Request from another website refused" }, 403);
  }
  await next();
};

const passwordBody = z.object({ password: z.string().default("") });

/** The socket address: a header could be invented by the caller to get new login attempts. */
function clientAddress(c: Context): string {
  const bindings = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return bindings?.incoming?.socket?.remoteAddress ?? "unknown";
}

/** `/v1/auth/*`: status, first setup, login and logout. These are the public routes. */
export function authRoutes(authStore: Database): Hono {
  const app = new Hono();

  /** Opens a session for the only user and sends the cookie; throws 409 when no user exists. */
  const logIn = (c: Context) => {
    const userId = getUserId(authStore);
    if (userId === null) throw fail(409, "No user configured");
    sendSessionCookie(c, createSession(authStore, userId));
    return c.json({ ok: true });
  };

  app.get("/status", (c) => {
    const session = getCookie(c, SESSION_COOKIE_NAME);
    const authenticated = Boolean(session && validateSession(authStore, session));
    return c.json({ setup_required: !hasPassword(authStore), authenticated });
  });

  app.post("/setup", async (c) => {
    const { password } = await readInput(c, passwordBody);
    // No await from here to the insert: two setups cannot both pass.
    if (hasPassword(authStore)) throw fail(409, "Password already set");
    if ([...password].length < 10) throw fail(422, "Password must be at least 10 characters");
    createPassword(authStore, password);
    return logIn(c);
  });

  app.post("/login", async (c) => {
    const { password } = await readInput(c, passwordBody);
    const address = clientAddress(c);
    if (!startLoginAttempt(address)) throw fail(429, "Too many login attempts");
    if (!verifyPassword(authStore, password)) throw fail(401, "Invalid password");
    clearLoginFailures(address);
    return logIn(c);
  });

  app.post("/logout", (c) => {
    const session = getCookie(c, SESSION_COOKIE_NAME);
    if (session) deleteSession(authStore, session);
    deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
    return c.json({ ok: true });
  });

  return app;
}
