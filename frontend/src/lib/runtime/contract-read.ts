import { RuntimeError } from "@/lib/runtime/client";

// Reading the Runtime's read contract: rows are coerced by type only (no aliases, no guessed field
// names), and a read the Runtime does not expose yet is reported, never filled with sample data.

export type Row = Record<string, unknown>;

/** Outcome of a contract read: the data, a missing record, or an endpoint this Runtime lacks. */
export type ContractRead<T> = { state: "ok"; data: T } | { state: "unavailable"; endpoint: string } | { state: "missing" };

/** True when the Runtime answered 404 "Read endpoint ... not found": the read predates this Runtime. */
export function isNotExposed(err: unknown): boolean {
  return err instanceof RuntimeError && err.status === 404 && /read endpoint/i.test(err.message);
}

export const obj = (v: unknown): Row | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : null);
export const arr = (v: unknown): Row[] => (Array.isArray(v) ? (v.filter((x) => obj(x)) as Row[]) : []);
export const str = (v: unknown): string | null => (typeof v === "string" && v.length ? v : typeof v === "number" ? String(v) : null);
export const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
export const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter((s): s is string => !!s) : []);

/** Runs a read: null becomes `missing`, a 404 on an unexposed endpoint `unavailable`, other 404s `missing`. */
export async function guarded<T>(endpoint: string, read: () => Promise<T | null>): Promise<ContractRead<T>> {
  try {
    const data = await read();
    return data === null ? { state: "missing" } : { state: "ok", data };
  } catch (err) {
    if (isNotExposed(err)) return { state: "unavailable", endpoint };
    if (err instanceof RuntimeError && err.status === 404) return { state: "missing" };
    throw err;
  }
}

/**
 * Where a read came from. `runtime`: the endpoint answered. `derived`: the endpoint is missing and the value
 * was rebuilt from other real reads (`note` says how). `unavailable`: nothing honest to show.
 */
export type Sourced<T> =
  | { source: "runtime"; data: T }
  | { source: "derived"; data: T; note: string }
  | { source: "unavailable"; note: string };

/** Wraps a read that may not exist yet: an unexposed endpoint becomes the fallback; anything else throws. */
export async function exposed<T>(read: () => Promise<T>, fallback: () => Promise<Sourced<T>>): Promise<Sourced<T>> {
  try {
    return { source: "runtime", data: await read() };
  } catch (err) {
    if (isNotExposed(err)) return fallback();
    throw err;
  }
}
