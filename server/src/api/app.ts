/** Assembles the HTTP API (auth, accounts, commands, reads, events) and serves the built cockpit. */
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve as resolvePath, sep } from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { isFile } from "../config/paths.ts";
import { logger } from "../log.ts";
import type { Supervisor } from "../runtime/supervisor.ts";
import { ensureInternalToken, ensureReadOnlyToken, handleResetPassword } from "../storage/auth.ts";
import { bumpConfigVersion, type ControlStore } from "../storage/control.ts";
import type { Database } from "../storage/database.ts";
import type { CheckOptions } from "./account-checks.ts";
import { accountRoutes } from "./accounts.ts";
import { authenticate, authRoutes, fail, refuseOtherSites, requireAuth } from "./auth.ts";
import { commandRoutes, type Resolve } from "./commands.ts";
import { eventRoutes, type StreamTimes } from "./events.ts";

const log = logger("api.app");

const MAX_BODY_BYTES = 1_000_000;
const FRONTEND_DIR = resolvePath(import.meta.dirname, "../../../frontend/dist");

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

export type AppOptions = {
  supervisor: Supervisor;
  authStore: Database;
  controlStore: ControlStore;
  /** The built cockpit; without an index.html nothing is served (development with Vite). */
  frontendDir?: string;
  /** The token that can do everything; the one of the data directory when omitted. */
  token?: string | null;
  readRoutes?: (resolve: Resolve) => Hono;
  marketRoutes?: (resolve: Resolve) => Hono;
  checks?: CheckOptions;
  streamTimes?: StreamTimes;
};

/**
 * The whole HTTP application. Every `/v1` and `/acct` route except `/v1/auth/*` needs a session cookie or a
 * token; `/healthz` is public. Account routes answer under `/v1` (first running account) and `/acct/{id}/v1`.
 */
export function createApp(options: AppOptions): Hono {
  const { supervisor, authStore, controlStore } = options;
  const dataDir = controlStore.dataDir;
  // A `reset-password` file wipes the password and all sessions.
  handleResetPassword(dataDir);
  const keys = {
    authStore,
    token: options.token || ensureInternalToken(dataDir),
    readOnlyToken: ensureReadOnlyToken(dataDir),
  };

  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return error.res ? error.getResponse() : c.json({ detail: error.message }, error.status);
    }
    log.error(`${c.req.method} ${c.req.path} failed`, error);
    return c.json({ detail: "Internal Server Error" }, 500);
  });
  app.notFound((c) => c.json({ detail: "Not Found" }, 404));

  app.use(refuseOtherSites);
  app.use(bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ detail: "Request body too large" }, 413) }));
  // Public routes first: the guard below does not reach what has already answered.
  app.get("/healthz", (c) => c.json({ ok: "true" }));
  app.route("/v1/auth", authRoutes(authStore));
  app.use("/v1/*", requireAuth(keys));
  app.use("/acct/*", requireAuth(keys));

  /** The running account a request is about (the first one if the URL names none); throws 503 if none runs. */
  const resolve: Resolve = (c) => {
    const accountId = c.req.param("accountId");
    if (accountId === undefined) {
      const first = supervisor.firstRunning();
      if (!first) throw fail(503, "No account running");
      return first;
    }
    const state = supervisor.get(accountId);
    if (state?.status !== "running" || !state.runtime) throw fail(503, `Account ${accountId} not running`);
    return state.runtime;
  };

  /** Marks the account's configuration as changed and restarts it if it is running. */
  const restartForNewModel = async (accountId: string) => {
    bumpConfigVersion(controlStore, accountId);
    await supervisor.restartIfRunning(accountId);
  };

  /** Builds the routes that work on one account: market data, reads, commands and events. */
  const accountApi = () => {
    const api = new Hono();
    // Before the reads: their generic `/read/:name` would take `/read/bars`.
    if (options.marketRoutes) api.route("/", options.marketRoutes(resolve));
    if (options.readRoutes) api.route("/", options.readRoutes(resolve));
    api.route("/", commandRoutes(resolve, restartForNewModel));
    api.route("/", eventRoutes(resolve, (c: Context) => authenticate(c, keys) !== null, options.streamTimes));
    return api;
  };
  app.route("/v1/accounts", accountRoutes({ controlStore, supervisor, checks: options.checks }));
  app.route("/v1", accountApi());
  app.route("/acct/:accountId/v1", accountApi());

  // Last: the catch-all must come after every API route.
  serveFrontend(app, options.frontendDir ?? FRONTEND_DIR);
  return app;
}

/** The file of the cockpit at `path`, or null; never one outside its folder. */
function cockpitFile(root: string, path: string): string | null {
  try {
    const file = realpathSync(resolvePath(root, `./${decodeURIComponent(path)}`));
    return file.startsWith(root + sep) && isFile(file) ? file : null;
  } catch {
    return null; // no such file, or a path that cannot be read: the page is served instead
  }
}

/** Serves the built cockpit at `/`, with index.html for the addresses of its pages. */
function serveFrontend(app: Hono, directory: string): void {
  if (!isFile(join(directory, "index.html"))) return;
  const root = realpathSync(directory);
  const index = join(root, "index.html");

  app.get("*", async (c) => {
    const path = c.req.path.slice(1);
    if (/^(v1|acct)(\/|$)/.test(path) || path === "healthz") throw fail(404, "Not found");
    const file = cockpitFile(root, path) ?? index;
    const headers: Record<string, string> = {
      "Content-Type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    };
    if (file === index) headers["Cache-Control"] = "no-cache";
    return c.body(await readFile(file), 200, headers);
  });
}
