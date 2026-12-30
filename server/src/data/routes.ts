/** Which vendors can serve each kind of data, in which order, and what the cockpit shows about them. */
import { errorText, logger } from "../log.ts";
import { VendorRefused, VendorUnavailable } from "./vendors/http.ts";

const log = logger("data.routes");

export type VendorName =
  | "yfinance" | "alpaca" | "sec" | "nasdaq" | "fred" | "federal_reserve" | "oecd" | "bea";

export type DataKind =
  | "prices" | "fundamentals" | "news" | "macro_calendar" | "earnings_calendar" | "macro_series"
  | "fx" | "insider" | "ratios" | "ratings" | "securities" | "sector_performance";

export type Route = { label: string; defaults: readonly VendorName[]; vendors: readonly VendorName[] };

/** A route with a single vendor, so there is no choice to make. */
const only = (label: string, vendor: VendorName): Route => ({ label, defaults: [vendor], vendors: [vendor] });
const CALENDAR: readonly VendorName[] = ["nasdaq", "fred", "bea", "federal_reserve"];

export const ROUTES: Record<DataKind, Route> = {
  prices: only("Price bars", "yfinance"),
  fundamentals: { label: "Financial statements", defaults: ["sec"], vendors: ["sec", "yfinance"] },
  news: { label: "News", defaults: ["alpaca"], vendors: ["alpaca", "yfinance"] },
  macro_calendar: { label: "Economic calendar", defaults: CALENDAR, vendors: CALENDAR },
  earnings_calendar: only("Earnings calendar", "nasdaq"),
  macro_series: { label: "Macro series", defaults: ["fred"], vendors: ["fred", "federal_reserve", "oecd"] },
  fx: only("Exchange rates", "yfinance"),
  insider: only("Insider trades", "sec"),
  ratios: only("Financial ratios", "yfinance"),
  ratings: only("Analyst consensus", "yfinance"),
  securities: only("Company profiles", "yfinance"),
  sector_performance: only("Sector performance", "yfinance"),
};

/** A vendor as the cockpit shows it; `credentials` are the names stored in control.db. */
export type Vendor = { label: string; needs_key: boolean; credentials: readonly string[] };

/** A vendor that needs no key. */
const keyless = (label: string): Vendor => ({ label, needs_key: false, credentials: [] });

export const VENDORS: Record<VendorName, Vendor> = {
  yfinance: keyless("Yahoo Finance"),
  alpaca: { label: "Alpaca", needs_key: true, credentials: ["ALPACA_API_KEY", "ALPACA_SECRET_KEY"] },
  sec: keyless("SEC EDGAR"),
  nasdaq: keyless("Nasdaq"),
  fred: { label: "FRED (St. Louis Fed)", needs_key: true, credentials: ["fred_api_key"] },
  federal_reserve: keyless("Federal Reserve"),
  oecd: keyless("OECD"),
  bea: keyless("Bureau of Economic Analysis"),
};

/**
 * The vendors to ask, from the stored `data.vendor.<kind>` text such as `nasdaq,fred`. A name that cannot
 * serve this kind (for example a dropped paid vendor) is skipped; with nothing left the defaults apply.
 */
export function vendorOrder(kind: DataKind, stored: string | null | undefined): VendorName[] {
  const route = ROUTES[kind];
  const names = (stored ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const usable = names.filter((name): name is VendorName => route.vendors.includes(name as VendorName));
  const unknown = names.filter((name) => !route.vendors.includes(name as VendorName));
  if (unknown.length) log.warning(`data.vendor.${kind}: ignoring unsupported vendor(s) ${unknown.join(", ")}`);
  return usable.length ? [...new Set(usable)] : [...route.defaults];
}

/**
 * The answer of the first vendor that can give one. The next is asked only when the one before is
 * unavailable or refuses the key, never when it answered "nothing".
 */
export async function askInOrder<T>(order: VendorName[], ask: (vendor: VendorName) => Promise<T>): Promise<T> {
  let failure: unknown = new Error("No vendor configured");
  for (const vendor of order) {
    try {
      return await ask(vendor);
    } catch (error) {
      if (!(error instanceof VendorUnavailable || error instanceof VendorRefused)) throw error;
      log.warning(`${vendor} cannot answer: ${errorText(error)}`);
      failure = error;
    }
  }
  throw failure;
}
