/** Calls the program: every read and command is typed by the function that answers it (server/src/api/contract.ts). */
import type {
  CommandAnswer, CommandInput, CommandName, ReadAnswer, ReadName, ReadQuery,
} from "../../../../server/src/api/contract.ts"

export type * from "../../../../server/src/api/contract.ts"

/** The `data` of a command that was carried out. */
export type CommandData<N extends CommandName> = Extract<CommandAnswer<N>, { ok: true }>["data"]

/** Every failed call throws this; `unreachable` separates a stopped program from an error it answered. */
export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly unreachable = false,
  ) {
    super(message)
    this.name = "RuntimeError"
  }
}

/** The program refused a command: `reasons` says why. Nothing was changed. */
export class CommandRefused extends Error {
  constructor(readonly reasons: string[]) {
    super(reasons.join(" · ") || "No reason given")
    this.name = "CommandRefused"
  }
}

/** What went wrong, in words for the user. */
export function errorText(error: unknown): string {
  if (error instanceof RuntimeError && error.unreachable) return "The program does not answer: nothing was sent."
  return error instanceof Error ? error.message : String(error)
}

/** The filters as the end of an address, for example `?ticker=AAPL&limit=5`; the empty ones are left out. */
function queryString(query: object): string {
  const entries = Object.entries(query).filter(([, value]) => value !== undefined && value !== null && value !== "")
  return entries.length ? `?${new URLSearchParams(entries.map(([key, value]) => [key, String(value)]))}` : ""
}

/** Calls an address of the program and returns its JSON answer; throws a `RuntimeError` when it fails. */
export async function request<T>(path: string, init?: RequestInit, onUnauthorized?: () => void): Promise<T> {
  const headers = { Accept: "application/json", ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers }
  const response = await fetch(path, { credentials: "same-origin", ...init, headers }).catch(() => null)
  // 502, 503 and 504 come from the proxy, or from an account that is not running.
  if (!response || [502, 503, 504].includes(response.status)) {
    throw new RuntimeError("The program does not answer", response?.status ?? null, true)
  }
  if (response.ok) return (await response.json()) as T
  if (response.status === 401) onUnauthorized?.() // the session ended: back to the login
  const body = await response.json().catch(() => null)
  const detail = body?.detail ?? response.statusText
  throw new RuntimeError(typeof detail === "string" ? detail : JSON.stringify(detail), response.status)
}

/** One account of the program. `base` is its address, for example `/acct/acc_1`. */
export class RuntimeClient {
  constructor(
    readonly base: string,
    readonly onUnauthorized?: () => void,
  ) {}

  /** Reads data by name. */
  read<N extends ReadName>(name: N, query?: ReadQuery<N>): Promise<ReadAnswer<N>> {
    return request(`${this.base}/v1/read/${name}${queryString(query ?? {})}`, undefined, this.onUnauthorized)
  }

  /** Runs a command. The new key lets the program ignore the same request if it arrives twice. */
  command<N extends CommandName>(name: N, input: CommandInput<N>): Promise<CommandAnswer<N>> {
    return request(`${this.base}/v1/commands/${name}`, {
      method: "POST",
      headers: { "Idempotency-Key": crypto.randomUUID(), "X-Actor": "cockpit" },
      body: JSON.stringify(input),
    }, this.onUnauthorized)
  }

  /** The address of the stream of events after the one with this id. */
  eventsUrl(after: number | null): string {
    return `${this.base}/v1/events${after === null ? "" : `?after=${after}`}`
  }
}
