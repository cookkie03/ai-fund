/** Which price bars to ask the vendor for (the first fill, then only the missing part), and when bars are old. */
import type { BarTimeframe } from "../config/defaults.ts";
import { addDays, dayStart, NEW_YORK, wallClock, zonedTime } from "./vendor-times.ts";

const DAY_MS = 86_400_000;
// Days of history per bar size. Intraday sizes are capped by Yahoo, the default vendor (1m: 7 days,
// 5m/15m/30m: 60 days); 1h matches the 90 days kept by retention; two years of daily bars cover a 200-day average.
export const HISTORY_DAYS: Record<BarTimeframe, number> = {
  "1m": 6, "5m": 58, "15m": 58, "30m": 58, "1h": 90, "1d": 730, "1w": 1825,
};
// The last stored bars are asked again: the newest was still open, the others reveal a vendor restatement.
const OVERLAP_BARS = 5;
// First bars can start a few days after the window does (weekend, holidays).
const FIRST_BAR_TOLERANCE_MS = 7 * DAY_MS;
// A stored closed bar that moves more than this was restated (stock split): the old history is on another scale.
const RESTATEMENT_THRESHOLD = 0.01;

/** What is read from a stored or fetched bar here. */
type Bar = { ts: string; c: number };

/** A stored ISO day or timestamp; one without a time zone is UTC; `null` when unreadable. */
export function storedTime(text: string): Date | null {
  const zoneless = text.includes("T") && !/(Z|[+-]\d\d:?\d\d)$/.test(text);
  const date = new Date(zoneless ? `${text}Z` : text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The time of a price bar in milliseconds; throws when unreadable. */
function barTime(bar: Bar): number {
  const time = storedTime(bar.ts);
  if (!time) throw new Error(`Unreadable bar time: ${bar.ts}`);
  return time.getTime();
}

/** Start of the whole history kept for a bar size. */
export function fullStart(interval: string, now: Date): Date {
  return new Date(now.getTime() - (HISTORY_DAYS[interval as BarTimeframe] ?? 30) * DAY_MS);
}

/**
 * Where the next request starts: near the last stored bar, or at the full window when nothing is stored or
 * the stored history does not reach far enough back. `stored` is in time order.
 */
export function fetchStart(stored: Bar[], interval: string, now: Date): Date {
  const start = fullStart(interval, now);
  if (!stored.length || barTime(stored[0]!) > start.getTime() + FIRST_BAR_TOLERANCE_MS) return start;
  const overlap = stored[stored.length - Math.min(OVERLAP_BARS, stored.length)]!;
  return new Date(Math.max(start.getTime(), barTime(overlap)));
}

/** True when the vendor changed the close of a bar that was already closed (for example after a split). */
export function wasRestated(before: Bar[], after: Bar[]): boolean {
  const newClose = new Map(after.map((bar) => [bar.ts, bar.c]));
  const closed = before.slice(-OVERLAP_BARS, -1); // the newest stored bar may have been still open
  return closed.some((bar) => bar.c && Math.abs((newClose.get(bar.ts) ?? bar.c) / bar.c - 1) > RESTATEMENT_THRESHOLD);
}

/** The most recent weekday 16:00 New York: daily bars fetched before it are incomplete. Issue #178. */
export function lastDailyClose(now: Date): Date {
  const local = wallClock(now, NEW_YORK);
  let day = local.hour < 16 ? addDays(local.day, -1) : local.day;
  while ([0, 6].includes(dayStart(day).getUTCDay())) day = addDays(day, -1);
  return zonedTime(day, 16, 0, NEW_YORK);
}
