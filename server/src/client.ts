/** Calls a running AI Fund over HTTP, for the command line. */
import { API_TOKEN, envValue, RUNTIME_URL, type Env } from "./config/env.ts";
import { DEFAULT_RUNTIME_URL } from "./config/defaults.ts";
import { dataDir } from "./config/paths.ts";
import { ensureReadOnlyToken, readInternalToken } from "./storage/auth.ts";

/** Why a call failed, with the exit code of the command line. */
export const EXIT_CODES = {
  command_refused: 1,
  runtime_error: 1,
  invalid_input: 2,
  runtime_unavailable: 3,
  unauthorized: 4,
  not_found: 5,
  confirmation_required: 6,
  timeout: 7,
} as const;
export type ErrorCode = keyof typeof EXIT_CODES;

const CODE_OF_STATUS: Record<number, ErrorCode> = {
  400: "invalid_input", 401: "unauthorized", 403: "unauthorized", 404: "not_found", 422: "invalid_input",
  503: "runtime_unavailable",
};

/** A call that failed: `code` is a stable name for the reason. */
export class CallError extends Error {
  code: ErrorCode;
  reasons: string[];

  constructor(code: ErrorCode, message: string, reasons: string[] = []) {
    super(message);
    this.code = code;
    this.reasons = reasons;
  }
}

export type ClientOptions = {
  url?: string;
  account?: string;
  timeoutMs?: number;
  /** Uses the local token the API accepts only for reads. */
  readOnly?: boolean;
  env?: Env;
};

/** The calls to one instance: `url`, else `AI_FUND_RUNTIME_URL`, else the local one. */
export function createClient(options: ClientOptions = {}) {
  const { env = process.env, timeoutMs = 30_000 } = options;
  const url = (options.url || envValue(RUNTIME_URL, env) || DEFAULT_RUNTIME_URL).replace(/\/+$/, "");
  if (!URL.canParse(url)) throw new CallError("invalid_input", `Not a valid address: ${url}`);
  const prefix = options.account ? `/acct/${encodeURIComponent(options.account)}/v1` : "/v1";

  /** The token of the environment or, only for this computer, the one saved in the data directory. */
  function token(): string | null {
    const given = envValue(API_TOKEN, env);
    if (given) return given;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) return null;
    return options.readOnly ? ensureReadOnlyToken(dataDir(env)) : readInternalToken(dataDir(env));
  }

  /** Sends one request and returns its JSON; every failure is a `CallError`. */
  async function request(path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
    const key = token();
    let response: Response;
    let body: any;
    try {
      response = await fetch(url + path, {
        ...init,
        headers: { ...init.headers, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        redirect: "error", // a redirect could take the token to another host
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await response.json();
    } catch (error) {
      if ((error as Error).name === "TimeoutError") {
        throw new CallError("timeout", `No answer within ${timeoutMs / 1000} seconds`);
      }
      if (error instanceof SyntaxError) throw new CallError("runtime_error", `${url} is not an AI Fund instance`);
      throw new CallError("runtime_unavailable", `No AI Fund on ${url}: start it with 'ai-fund run' (or docker compose up)`);
    }
    if (response.ok) return body;
    const detail = typeof body?.detail === "string" ? body.detail : JSON.stringify(body?.detail ?? body);
    throw new CallError(CODE_OF_STATUS[response.status] ?? "runtime_error", detail);
  }

  return {
    /** A path of the API that belongs to the instance, for example `/v1/accounts`. */
    get: (path: string) => request(path),
    /** The state of the account. */
    health: () => request(`${prefix}/health`),
    /** One read of the API, for example `read("cycles", { ticker: "AAPL" })`. */
    read: (name: string, filters: Record<string, string> = {}) =>
      request(`${prefix}/read/${encodeURIComponent(name)}?${new URLSearchParams(filters)}`),
    /** Runs a command once per `commandId`; one that is refused is thrown. */
    async command(name: string, payload: unknown, commandId: string) {
      const result = await request(`${prefix}/commands/${encodeURIComponent(name)}`, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json", "Idempotency-Key": commandId, "X-Actor": "cli" },
      }).catch((error: CallError) => {
        if (error.code !== "timeout") throw error;
        throw new CallError("timeout", `${error.message}. It may have been applied: repeat it with --id ${commandId}`);
      });
      if (!result.ok) throw new CallError("command_refused", `${name} refused: ${result.reasons.join("; ")}`, result.reasons);
      return result.data;
    },
  };
}
