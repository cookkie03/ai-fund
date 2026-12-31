/** What a data request needs from the account that makes it. */
import { type DataKind, type VendorName, vendorOrder } from "./routes.ts";
import { type Spellings, withSpellings } from "./spellings.ts";

export type DataAccount = {
  /** Stored settings: `data.vendor.<kind>` and `data.sec_user_agent`. */
  settings: Record<string, string | undefined>;
  /** Stored credentials by field name: `fred_api_key`, `ALPACA_API_KEY`, `ALPACA_SECRET_KEY`. */
  credentials: Record<string, string | undefined>;
  spellings?: Spellings;
};

/** The vendors this account asks for a kind of data. */
export function orderFor(account: DataAccount, kind: DataKind): VendorName[] {
  return vendorOrder(kind, account.settings[`data.vendor.${kind}`]);
}

/** The contact text the SEC asks for in its requests, taken from the account settings; "" when not set. */
export function secUserAgent(account: DataAccount): string {
  return account.settings["data.sec_user_agent"] ?? "";
}

/** Fetches about one symbol, in the spelling the vendor understands. */
export function bySymbol<T>(
  account: DataAccount,
  vendor: VendorName,
  symbol: string,
  empty: T,
  fetch: (spelling: string) => Promise<T>,
  isEmpty: (answer: T) => boolean,
): Promise<T> {
  return withSpellings(account.spellings, vendor, symbol, empty, fetch, isEmpty);
}

/** `" aapl "` as `"AAPL"`. */
export const canonical = (symbol: string) => symbol.trim().toUpperCase();

/** Today's date in UTC, as YYYY-MM-DD. */
export const today = () => new Date().toISOString().slice(0, 10);
