/** When the bars of the market session close, in the exchange's time zone (`schedule.timezone`). */
import type { ScheduleHours } from "../../config/office-settings.ts";
import { storedTime } from "../../data/price-window.ts";
import { addDays, dayStart, wallClock, zonedTime } from "../../data/vendor-times.ts";

const DAY = 86_400_000;
// The session's last bar closes with the market: a job may start this much later and still evaluate it.
const LAST_BAR_GRACE = 15 * 60_000;
const FRIDAY = 4;

/** The day of the week of `2026-12-30`, counted from Monday = 0. */
function weekday(day: string): number {
  return (dayStart(day).getUTCDay() + 6) % 7;
}

/** Open and close of the market on `day`; a session time that cannot be read is an error. */
function sessionHours(day: string, hours: ScheduleHours): { open: Date; close: Date } {
  /** The instant of one `HH:MM` setting on `day`. */
  const at = (text: string): Date => {
    const match = /^(\d\d):(\d\d)/.exec(text);
    if (!match) throw new Error(`Unreadable session time: ${text}`);
    return zonedTime(day, Number(match[1]), Number(match[2]), hours.timezone);
  };
  return { open: at(hours.market_open), close: at(hours.market_close) };
}

/** Whether `now` falls inside the session of a weekday (holidays ignored). */
function inSession(now: Date, hours: ScheduleHours): boolean {
  const { day } = wallClock(now, hours.timezone);
  const { open, close } = sessionHours(day, hours);
  return weekday(day) <= FRIDAY && open <= now && now <= close;
}

/** True during the session and just after it, when its last bar closes. */
export function sessionBarCanClose(now: Date, hours: ScheduleHours): boolean {
  return inSession(now, hours) || inSession(new Date(now.getTime() - LAST_BAR_GRACE), hours);
}

/**
 * First bar close later than `after`: 1h bars from 9:30 close at 10:30 ... 15:30 and 16:00.
 * Daily bars close with the session, weekly bars with Friday's session. `interval` is in milliseconds.
 */
export function nextBarClose(after: Date, hours: ScheduleHours, interval: number): Date {
  const weekly = interval > DAY;
  for (let day = wallClock(after, hours.timezone).day; ; day = addDays(day, 1)) {
    const { open, close } = sessionHours(day, hours);
    const isBarDay = weekly ? weekday(day) === FRIDAY : weekday(day) <= FRIDAY;
    if (!isBarDay || after >= close) continue;
    let barClose = open.getTime() + interval;
    while (barClose <= after.getTime()) barClose += interval;
    return new Date(Math.min(barClose, close.getTime()));
  }
}

/**
 * When the bar that starts at `ts` is complete: one interval later, or at the session close if that comes
 * first. A weekly bar is complete at the close of its Friday.
 */
export function barEnd(ts: string, hours: ScheduleHours, interval: number): Date {
  const start = storedTime(ts);
  if (!start) throw new Error(`Unreadable bar time: ${ts}`);
  let lastDay = start.toISOString().slice(0, 10);
  if (interval > DAY) lastDay = addDays(lastDay, FRIDAY - weekday(lastDay));
  const { close } = sessionHours(lastDay, hours);
  const end = new Date(start.getTime() + interval);
  // A bar outside regular hours starts after the close: the session does not cut it.
  return start < close && close < end ? close : end;
}

/** The later of two times: a job that is overdue runs now. */
export function latest(a: Date, b: Date): Date {
  return a > b ? a : b;
}
