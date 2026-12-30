/** Pause of a vendor that answers with a rate limit, per data kind, remembered in the DB across restarts. */
import { toIso } from "../clock.ts";
import { errorText } from "../log.ts";
import type { Database } from "../storage/database.ts";
import { readState, writeState } from "./cache-writes.ts";
import { storedTime } from "./price-window.ts";
import { VendorUnavailable } from "./vendors/http.ts";

const BACKOFF_START_S = 60;
const BACKOFF_MAX_S = 3600;
const RATE_LIMIT = /\b(429|403)\b|rate.?limit|too many requests/i;
/** The key under which the backoff state of one kind of data is saved. */
const stateKey = (kind: string) => `extractor.backoff.${kind}`;

type Pause = { until: string; delay_s: number; error: string };

/** True when the error says that the vendor wants fewer requests. */
export function isRateLimited(error: unknown): boolean {
  if (error instanceof VendorUnavailable && error.retryAfterMs !== null) return true;
  return RATE_LIMIT.test(errorText(error));
}

/** When the pause of this kind ends, or `null` when it is not paused. */
export function pausedUntil(db: Database, kind: string, now: Date): Date | null {
  const until = storedTime(readState<Pause>(db, stateKey(kind))?.until ?? "");
  return until && until > now ? until : null;
}

/** The error that caused the last pause. */
export function pauseError(db: Database, kind: string): string | null {
  return readState<Pause>(db, stateKey(kind))?.error ?? null;
}

/** Pauses the vendor: as long as it asks, or 1 minute, doubling up to 1 hour while it keeps refusing. */
export function recordRateLimit(db: Database, kind: string, error: unknown, now: Date): Date {
  const previous = readState<Pause>(db, stateKey(kind))?.delay_s ?? 0;
  const asked = error instanceof VendorUnavailable ? error.retryAfterMs : null;
  const delay = asked !== null ? asked / 1000 : previous ? Math.min(BACKOFF_MAX_S, previous * 2) : BACKOFF_START_S;
  const until = new Date(now.getTime() + delay * 1000);
  writeState(db, stateKey(kind), { until: toIso(until), delay_s: delay, error: errorText(error).slice(0, 300) }, toIso(now));
  return until;
}

/** The vendor answered: the next rate limit starts again from the shortest pause. */
export function clearPause(db: Database, kind: string): void {
  db.run("DELETE FROM system_state WHERE key = ?", stateKey(kind));
}
