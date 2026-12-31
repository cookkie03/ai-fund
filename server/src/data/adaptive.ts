/**
 * When each (kind, ticker) is due. Prices of a name that is held, or trading close to a level that matters
 * (entry, stop, target), refresh at their base interval; names far from any level, and every name while the
 * market is closed, slow down to 4x. The session comes from the `schedule` settings. News never slows down.
 */
import { toIso } from "../clock.ts";
import { type OfficeSettings, officeSettingsSchema } from "../config/office-settings.ts";
import { errorText, logger } from "../log.ts";
import type { Database } from "../storage/database.ts";
import { pausedUntil } from "./backoff.ts";
import { type CacheKind, readState, where, writeState } from "./cache-writes.ts";
import { storedTime } from "./price-window.ts";
import { dayStart, wallClock } from "./vendor-times.ts";

const log = logger("data.adaptive");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const BASE_INTERVALS: Record<CacheKind, number> = {
  prices_ohlcv: HOUR, // replaced by the bar timeframe
  news: 15 * MINUTE,
  fundamentals: 24 * HOUR,
  ratios: 24 * HOUR,
  ratings: 24 * HOUR,
  securities: 24 * HOUR,
  earnings: 24 * HOUR,
  insider: 12 * HOUR,
  macro_series: 6 * HOUR,
  econ_calendar: 6 * HOUR,
  sector_performance: HOUR,
};
const NEAR_ATR = 1;
const FAR_ATR = 3;
const SLOW_FACTOR = 4;
// An older attempt no longer delays anything: every item is due again before this much time has passed.
const ATTEMPT_HORIZON = Math.max(...Object.values(BASE_INTERVALS)) * SLOW_FACTOR;
const ATTEMPTS_KEY = "extractor.attempts";
const ERRORS_KEY = "extractor.errors";
// Kinds whose rows are not per ticker.
const MARKET_WIDE: CacheKind[] = ["macro_series", "econ_calendar", "sector_performance"];

export type Hours = OfficeSettings["schedule"];
/** What changes the intervals: the session, and how long one price bar lasts (milliseconds). */
export type Schedule = { hours?: Hours; barInterval?: number };

/** True on weekdays inside the configured session (default 9:30-16:00 New York; holidays ignored). */
export function isMarketOpen(now: Date, hours: Hours = officeSettingsSchema.parse({}).schedule): boolean {
  const local = wallClock(now, hours.timezone);
  /** Turns "HH:MM" into minutes since midnight. */
  const minutes = (text: string) => Number(text.split(":")[0]) * 60 + Number(text.split(":")[1]);
  const clock = local.hour * 60 + local.minute;
  const weekend = [0, 6].includes(dayStart(local.day).getUTCDay());
  return !weekend && minutes(hours.market_open) <= clock && clock < minutes(hours.market_close);
}

/** 1 when held or within 1 ATR of a level, 4 beyond 3 ATR (or with no known level), linear between. */
export function urgencyFactor(distanceAtr: number | null, held: boolean): number {
  if (held) return 1;
  if (distanceAtr === null || distanceAtr >= FAR_ATR) return SLOW_FACTOR;
  if (distanceAtr <= NEAR_ATR) return 1;
  return 1 + ((distanceAtr - NEAR_ATR) / (FAR_ATR - NEAR_ATR)) * (SLOW_FACTOR - 1);
}

/** Latest close and ATR(14) from the stored bars of the latest interval. */
function closeAndAtr(db: Database, ticker: string): [number | null, number | null] {
  const rows = db.all<{ h: number; l: number; c: number }>(
    "SELECT h, l, c FROM prices_ohlcv WHERE symbol = ? AND interval = " +
      "(SELECT interval FROM prices_ohlcv WHERE symbol = ? ORDER BY ts DESC LIMIT 1) ORDER BY ts DESC LIMIT 15",
    ticker, ticker,
  ).reverse();
  const close = rows.at(-1)?.c ?? null;
  if (rows.length < 2) return [close, null];
  const ranges = rows.slice(1).map((bar, index) => {
    const before = rows[index]!.c;
    return Math.max(bar.h - bar.l, Math.abs(bar.h - before), Math.abs(bar.l - before));
  });
  const atr = ranges.reduce((sum, range) => sum + range, 0) / ranges.length;
  return [close, atr > 0 ? atr : null];
}

/** A stored JSON value that only speeds up or slows down refreshes: unreadable is logged and ignored. */
function lenientJson(text: string | null | undefined, what: string): any {
  try {
    return text ? JSON.parse(text) : null;
  } catch (error) {
    log.warning(`${what} unreadable: ${errorText(error)}`);
    return null;
  }
}

/** Whether the ticker is held, and its distance in ATR from the nearest level (`null` when unknown). */
function tickerContext(db: Database, ticker: string): [boolean, number | null] {
  const trades = db.all<{ entry_price: unknown; stop_price: unknown; target_price: unknown }>(
    "SELECT entry_price, stop_price, target_price FROM trades WHERE ticker = ? AND closed_ts IS NULL", ticker,
  );
  const levels = trades.flatMap((trade) => [trade.entry_price, trade.stop_price, trade.target_price])
    .filter((value) => value !== null).map(Number);
  const state = db.get<{ state_json: string }>("SELECT state_json FROM ticker_state WHERE ticker = ?", ticker);
  const draft = lenientJson(state?.state_json, `Dossier of ${ticker}`)?.draft ?? {};
  for (const value of [draft.entry, draft.stop, draft.take_profit]) {
    if (typeof value === "number" && value > 0) levels.push(value);
  }
  const snapshot = db.get<{ positions_json: string }>(
    "SELECT positions_json FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1",
  );
  const positions = lenientJson(snapshot?.positions_json, "Portfolio positions");
  const inSnapshot = Array.isArray(positions) &&
    positions.some((position) => String(position?.symbol || position?.ticker || "").toUpperCase() === ticker);
  const held = trades.length > 0 || inSnapshot;
  const [price, atr] = closeAndAtr(db, ticker);
  if (price === null || atr === null || !levels.length) return [held, null];
  return [held, Math.min(...levels.map((level) => Math.abs(price - level))) / atr];
}

/** The refresh interval of one (kind, ticker) item, in milliseconds. */
export function intervalFor(db: Database, kind: CacheKind, key: string | null, now: Date, schedule: Schedule = {}): number {
  if (kind !== "prices_ohlcv") return BASE_INTERVALS[kind];
  const base = schedule.barInterval ?? BASE_INTERVALS.prices_ohlcv;
  if (key === null) return isMarketOpen(now, schedule.hours) ? base : base * SLOW_FACTOR;
  if (!isMarketOpen(now, schedule.hours)) return base * SLOW_FACTOR;
  const [held, distance] = tickerContext(db, key.toUpperCase());
  return base * urgencyFactor(distance, held);
}

/**
 * The latest `fetched_at` of a kind (for one ticker when `key` is given). Prices look at daily bars only:
 * they are the ones the refresh job keeps, and an hourly read must not make them look fresh.
 */
export function lastFetch(db: Database, kind: CacheKind, key: string | null): Date | null {
  const ticker = MARKET_WIDE.includes(kind) ? null : key?.toUpperCase() ?? null;
  const [filter, params] = where(kind, ticker, kind === "prices_ohlcv" && ticker !== null ? "1d" : undefined);
  const row = db.get<{ last: string | null }>(`SELECT MAX(fetched_at) AS last FROM ${kind} ${filter}`, ...params);
  return storedTime(row?.last ?? "");
}

/** Remembers when an item was last tried, so that a failing one waits a full interval. */
export function markAttempt(db: Database, kind: CacheKind, key: string | null, now: Date): void {
  const attempts = readState<Record<string, string>>(db, ATTEMPTS_KEY) ?? {};
  attempts[`${kind}|${key ?? ""}`] = toIso(now);
  const horizon = now.getTime() - ATTEMPT_HORIZON;
  const recent = Object.entries(attempts).filter(([, at]) => (storedTime(at)?.getTime() ?? 0) >= horizon);
  writeState(db, ATTEMPTS_KEY, Object.fromEntries(recent), toIso(now));
}

/** When one item is due: one interval after its last fetch or attempt, and not while its vendor is paused. */
export function nextDue(db: Database, kind: CacheKind, key: string | null, now: Date, schedule: Schedule = {}): Date {
  const attempt = readState<Record<string, string>>(db, ATTEMPTS_KEY)?.[`${kind}|${key ?? ""}`];
  const seen = [lastFetch(db, kind, key), storedTime(attempt ?? "")].flatMap((time) => (time ? [time.getTime()] : []));
  const due = seen.length ? Math.max(...seen) + intervalFor(db, kind, key, now, schedule) : now.getTime();
  return new Date(Math.max(due, pausedUntil(db, kind, now)?.getTime() ?? 0));
}

/** Saves the last error of each kind just tried (`null` clears it), for the status page. */
export function recordErrors(db: Database, errors: Record<string, string | null>, now: Date): void {
  const saved = Object.entries({ ...lastErrors(db), ...errors }).filter(([, text]) => text);
  writeState(db, ERRORS_KEY, Object.fromEntries(saved), toIso(now));
}

/** The last error per kind, for the kinds whose latest refresh had one. */
export function lastErrors(db: Database): Record<string, string | null> {
  return readState<Record<string, string>>(db, ERRORS_KEY) ?? {};
}
