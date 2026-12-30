/** One way to call a vendor: a timeout, a shared limiter per host, and errors that say what to do next. */
import { z } from "zod";
import { errorText } from "../../log.ts";

/** The vendor cannot answer now (network, rate limit, server error, changed format): another one may. */
export class VendorUnavailable extends Error {
  retryAfterMs: number | null;
  constructor(message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "VendorUnavailable";
    this.retryAfterMs = retryAfterMs;
  }
}

/** The key is missing or the vendor refuses it. */
export class VendorRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VendorRefused";
  }
}

// Least time between two requests to a host, shared by every account of the process.
const INTERVAL_MS: Record<string, number> = {
  sec: 110, // the SEC allows 10 requests per second
  "api.nasdaq.com": 250, // blocks bursts
  "api.stlouisfed.org": 500, // 120 requests per minute
  "sdmx.oecd.org": 1000,
};
const DEFAULT_INTERVAL_MS = 100;
const nextSlot = new Map<string, number>();

/** Waits until this request may leave. */
export async function waitTurn(url: URL): Promise<void> {
  const host = url.hostname.endsWith("sec.gov") ? "sec" : url.hostname;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + (INTERVAL_MS[host] ?? DEFAULT_INTERVAL_MS));
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
}

export type RequestOptions = { headers?: Record<string, string>; timeoutMs?: number };

/** The text of a successful answer; `null` for 404. No query string (it can hold a key) reaches an error. */
export async function fetchText(address: string, options: RequestOptions = {}): Promise<string | null> {
  const url = new URL(address);
  const where = `${url.hostname}${url.pathname}`;
  await waitTurn(url);
  let response: Response;
  let body: string;
  try {
    const signal = AbortSignal.timeout(options.timeoutMs ?? 20_000);
    response = await fetch(url, { headers: options.headers ?? {}, signal });
    body = await response.text();
  } catch (error) {
    throw new VendorUnavailable(`${where}: ${errorText(error)}`);
  }
  if (response.status === 404) return null;
  if (response.status === 401) throw new VendorRefused(`${where}: HTTP 401`);
  if (!response.ok) {
    const seconds = Number(response.headers.get("retry-after"));
    throw new VendorUnavailable(`${where}: HTTP ${response.status}`, seconds > 0 ? seconds * 1000 : null);
  }
  return body;
}

/** Checks a vendor answer against what we read from it. */
export function parseAnswer<T extends z.ZodType>(vendor: string, schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new VendorUnavailable(`${vendor} changed its format at ${issue?.path.join(".")}: ${issue?.message}`);
}

/** JSON text as a value; text that is not JSON is a changed format. */
export function parseJson(vendor: string, text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, "")); // the Federal Reserve file starts with a byte order mark
  } catch (error) {
    throw new VendorUnavailable(`${vendor} did not answer with JSON: ${errorText(error)}`);
  }
}

/** A JSON answer of a vendor, checked; a 404 is an error, ask `fetchText` when it means "nothing". */
export async function fetchJson<T extends z.ZodType>(
  vendor: string,
  address: string,
  schema: T,
  options: RequestOptions = {},
): Promise<z.output<T>> {
  const text = await fetchText(address, options);
  if (text === null) throw new VendorUnavailable(`${vendor}: HTTP 404`);
  return parseAnswer(vendor, schema, parseJson(vendor, text));
}

/** A number written by a vendor (`"3.1%"`, `"1,234"`); anything unreadable is null. */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/%+$/, "").replaceAll(",", "");
  return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text) ? Number(text) : null;
}
