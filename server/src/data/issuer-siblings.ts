/** The other listings of the same issuer (share classes), learned from the SEC list and kept in the DB. */
import { type Clock, toIso } from "../clock.ts";
import { errorText, logger } from "../log.ts";
import type { Database } from "../storage/database.ts";
import { readState, writeState } from "./cache-writes.ts";
import { storedTime } from "./price-window.ts";
import { CLASS_SEPARATORS, symbolVariants } from "./symbols.ts";
import { VendorRefused } from "./vendors/http.ts";

const log = logger("data.siblings");
const STATE_KEY = "issuer.siblings.v2";
const RETRY_AFTER_MS = 6 * 3_600_000;
const MAX_SIBLINGS = 5;

export type Company = { ticker: string; cik: number | string };
type Known = { map: Record<string, string[]>; loader_failure_until: string | null };

/** The share class separator used in the symbol, or undefined. */
const separatorOf = (symbol: string) => CLASS_SEPARATORS.find((separator) => symbol.includes(separator));

/** The part of a symbol before its class separator. */
function root(symbol: string): string {
  const separator = separatorOf(symbol);
  return separator ? symbol.slice(0, symbol.indexOf(separator)) : symbol;
}

/** A share class keeps the root: at least three equal first characters, or the whole shorter root. */
function sameRoot(a: string, b: string): boolean {
  const [first, second] = [root(a), root(b)];
  const need = Math.min(3, first.length, second.length);
  return need > 0 && first.slice(0, need) === second.slice(0, need);
}

/** `sibling` written with the separator of `symbol`: the SEC writes `XYZ-A` where we write `XYZ.A`. */
function inStyleOf(symbol: string, sibling: string): string {
  const own = separatorOf(symbol);
  const theirs = separatorOf(sibling);
  if (!own || !theirs) return sibling;
  const base = symbol.slice(0, symbol.indexOf(own));
  const suffix = sibling.slice(sibling.indexOf(theirs) + 1);
  return base && suffix && root(symbol) && root(sibling) ? base + own + suffix : sibling;
}

/** The other share classes of the same company, such as GOOG for GOOGL. */
function computeSiblings(symbol: string, companies: Company[]): string[] {
  const variants = new Set(symbolVariants(symbol));
  const listed = companies.map((company) => ({ ticker: company.ticker.trim().toUpperCase(), cik: String(company.cik) }));
  const cik = listed.find((company) => variants.has(company.ticker))?.cik;
  if (!cik) return [];
  // The same CIK is not enough: an issuer may also file unrelated products (notes, ETNs) under other roots.
  const siblings = listed
    .filter((c) => c.cik === cik && c.ticker && !variants.has(c.ticker) && sameRoot(symbol, c.ticker))
    .map((c) => inStyleOf(symbol, c.ticker));
  return [...new Set(siblings)].sort().slice(0, MAX_SIBLINGS);
}

/**
 * The sibling share classes of a symbol, written its way. Known symbols come from the DB without asking the
 * SEC. Never rejects: news must still be read without them.
 */
export async function issuerSiblings(
  db: Database,
  symbol: string,
  companies: () => Promise<Company[]>,
  clock: Clock,
): Promise<string[]> {
  const canonical = symbol.trim().toUpperCase();
  if (!canonical) return [];
  /** The saved company siblings, or an empty start. */
  const load = (): Known => ({ map: {}, loader_failure_until: null, ...readState<Known>(db, STATE_KEY) });
  /** Saves the company siblings. */
  const save = (known: Known) => writeState(db, STATE_KEY, known, toIso(clock()));

  const before = load();
  if (before.map[canonical]) return before.map[canonical];
  const until = storedTime(before.loader_failure_until ?? "");
  if (until && until > clock()) return [];
  let listed: Company[];
  try {
    listed = await companies();
  } catch (error) {
    log.warning(`No sibling share classes of ${canonical}: ${errorText(error)}`);
    // A missing SEC identity fails without a request and is retried as soon as it is written.
    if (!(error instanceof VendorRefused)) {
      save({ ...load(), loader_failure_until: toIso(new Date(clock().getTime() + RETRY_AFTER_MS)) });
    }
    return [];
  }
  if (!listed.length) return [];
  const siblings = computeSiblings(canonical, listed);
  const known = load(); // other symbols may have been saved while we waited
  known.map[canonical] = siblings;
  save({ ...known, loader_failure_until: null });
  return siblings;
}
