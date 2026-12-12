import { isNotExposed } from "@/features/office/api";
import { toNum } from "@/lib/format";
import type { RuntimeClient } from "@/lib/runtime/client";
import type { EquityPoint, Order, PortfolioSnapshot, Trade } from "@/lib/runtime/types";
import type { Period, Sourced } from "./types";

// Shared building blocks of the Portfolio read adapters (see the contract note in ./api.ts).

export type Row = Record<string, unknown>;

export const str = (v: unknown): string | null => (typeof v === "string" && v.length ? v : null);
export const num = (v: unknown): number | null => toNum(v);
export const list = (v: unknown, key: string): Row[] => {
  if (Array.isArray(v)) return v as Row[];
  if (v && typeof v === "object" && Array.isArray((v as Row)[key])) return (v as Row)[key] as Row[];
  return [];
};

export async function exposed<T>(read: () => Promise<T>, fallback: () => Promise<Sourced<T>>): Promise<Sourced<T>> {
  try {
    return { source: "runtime", data: await read() };
  } catch (err) {
    if (isNotExposed(err)) return fallback();
    throw err;
  }
}

export const unavailable = (endpoint: string, what: string) => async (): Promise<Sourced<never>> => ({
  source: "unavailable",
  note: `${what} arrives with /v1/read/${endpoint}, which the Runtime does not expose yet.`,
});

/** Real reads the derived views are rebuilt from, fetched once per adapter call. */
export type Base = { snapshot: PortfolioSnapshot | null; history: EquityPoint[]; trades: Trade[]; orders: Order[] };

export async function base(client: RuntimeClient, parts: (keyof Base)[]): Promise<Base> {
  const want = new Set(parts);
  const [snapshot, history, trades, orders] = await Promise.all([
    want.has("snapshot") ? client.portfolio() : null,
    want.has("history") ? client.equityHistory() : [],
    want.has("trades") ? client.trades({ limit: 500 }) : [],
    want.has("orders") ? client.orders(undefined, 500) : [],
  ]);
  return { snapshot: snapshot ?? null, history: history ?? [], trades: trades ?? [], orders: orders ?? [] };
}

export const DAY = 86_400_000;
// Trading days are New York dates, as in the top bar's day P&L.
const nyDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export const tradingDay = (ms: number) => nyDay.format(new Date(ms));

/** Start of a period window, or null for ALL. */
export function periodStart(period: Period, now = Date.now()): number | null {
  const d = new Date(now);
  switch (period) {
    case "1D":
      return now - DAY;
    case "1W":
      return now - 7 * DAY;
    case "1M":
      return new Date(d.getFullYear(), d.getMonth() - 1, d.getDate()).getTime();
    case "3M":
      return new Date(d.getFullYear(), d.getMonth() - 3, d.getDate()).getTime();
    case "YTD":
      return new Date(d.getFullYear(), 0, 1).getTime();
    case "1Y":
      return new Date(d.getFullYear() - 1, d.getMonth(), d.getDate()).getTime();
    default:
      return null;
  }
}
