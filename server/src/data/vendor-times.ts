/** The one place where a vendor's day or local time becomes UTC. */

export const NEW_YORK = "America/New_York";
export const CHICAGO = "America/Chicago";

/** The calendar day and clock time of an instant in a time zone. */
export function wallClock(date: Date, zone: string): { day: string; hour: number; minute: number } {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(format.formatToParts(date).map((part) => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** 00:00 UTC of a day written `2026-12-30`; anything else is an error. */
export function dayStart(day: string): Date {
  const date = new Date(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || Number.isNaN(date.getTime())) throw new Error(`Unreadable day: ${day}`);
  return date;
}

/** The day `days` after (or before, when negative) a day written `2026-12-30`. */
export function addDays(day: string, days: number): string {
  return new Date(dayStart(day).getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

/** A clock time of a zone in UTC, for example `zonedTime("2026-07-01", 9, 30, NEW_YORK)` is 13:30 UTC. */
export function zonedTime(day: string, hour: number, minute: number, zone: string): Date {
  const asUtc = dayStart(day).getTime() + (hour * 60 + minute) * 60_000;
  /** The difference in milliseconds between the zone's wall clock and UTC at that instant. */
  const offset = (instant: number) => {
    const clock = wallClock(new Date(instant), zone);
    return dayStart(clock.day).getTime() + (clock.hour * 60 + clock.minute) * 60_000 - instant;
  };
  // Twice: the offset at the first guess can be the one of the other side of a clock change.
  return new Date(asUtc - offset(asUtc - offset(asUtc)));
}

/** UTC text with `+00:00`, the format of stored calendar events. */
export function isoOffset(date: Date): string {
  return date.toISOString().replace(".000Z", "Z").replace("Z", "+00:00");
}
