/** Spellings of a symbol: the variants of its share-class separator, and which one each vendor answers to. */
import { type Clock, toIso } from "../clock.ts";
import { logger } from "../log.ts";
import type { Database } from "../storage/database.ts";
import { readState, writeState } from "./cache-writes.ts";
import { storedTime } from "./price-window.ts";
import type { Spellings } from "./spellings.ts";

const log = logger("data.symbols");
/** Characters that may separate a share class or series, for example in `BRK.B`. */
export const CLASS_SEPARATORS = [".", "-", "/", " "];
const STATE_KEY = "symbol.resolver.v1";
const RETRY_AFTER_MS = 24 * 3_600_000;

type Learned = { map: Record<string, Record<string, string>>; failures: Record<string, string> };

/** The symbol first, then with every other separator and with none: `BRK.B`, `BRK-B`, ..., `BRKB`. */
export function symbolVariants(symbol: string): string[] {
  const canonical = symbol.trim().toUpperCase();
  if (!canonical) return [];
  const used = CLASS_SEPARATORS.find((separator) => canonical.includes(separator));
  if (!used) return [canonical];
  const base = canonical.slice(0, canonical.indexOf(used));
  const suffix = canonical.slice(canonical.indexOf(used) + 1);
  if (!base || !suffix) return [canonical];
  return [...new Set([canonical, ...CLASS_SEPARATORS.map((sep) => base + sep + suffix), base + suffix])];
}

/** A resolver that remembers, in `system_state`, the spelling that worked for each vendor and symbol. */
export function symbolResolver(db: Database, clock: Clock): Spellings {
  /** The saved symbol spellings and failures, or an empty start. */
  const load = (): Learned => ({ map: {}, failures: {}, ...readState<Learned>(db, STATE_KEY) });
  /** Saves the learned symbol spellings. */
  const save = (learned: Learned) => writeState(db, STATE_KEY, learned, toIso(clock()));
  /** The vendor name in lower case and the symbol in upper case. */
  const names = (vendor: string, symbol: string) =>
    [vendor.trim().toLowerCase(), symbol.trim().toUpperCase()] as const;

  return {
    /** The spellings to try in order; after a full scan failed, only the symbol itself for a day. */
    resolve(vendorName, symbol) {
      const [vendor, canonical] = names(vendorName, symbol);
      if (!canonical) return [];
      if (!vendor) return [canonical];
      const learned = load();
      const variants = symbolVariants(canonical);
      const remembered = learned.map[vendor]?.[canonical];
      if (remembered && remembered !== canonical) return [remembered, ...variants.filter((v) => v !== remembered)];
      const until = storedTime(learned.failures[`${vendor}|${canonical}`] ?? "");
      return until && until > clock() ? [canonical] : variants;
    },

    /** Records the spelling that worked for a vendor. */
    remember(vendorName, symbol, spelling) {
      const [vendor, canonical] = names(vendorName, symbol);
      const found = spelling.trim().toUpperCase();
      if (!vendor || !canonical || !found || found === canonical) return;
      const learned = load();
      (learned.map[vendor] ??= {})[canonical] = found;
      delete learned.failures[`${vendor}|${canonical}`];
      save(learned);
      log.info(`symbol ${canonical} resolved to ${found} for vendor ${vendor}`);
    },

    /** Records that no spelling works, so they are not all tried again for a day. */
    forgetFailure(vendorName, symbol) {
      const [vendor, canonical] = names(vendorName, symbol);
      if (!vendor || !canonical) return;
      const learned = load();
      learned.failures[`${vendor}|${canonical}`] = toIso(new Date(clock().getTime() + RETRY_AFTER_MS));
      save(learned);
      log.warning(`no spelling works for vendor ${vendor} symbol ${canonical}; retry in 24h`);
    },
  };
}
