/** The economic calendar: which events are the same release, and one calendar merged from every vendor. */
import type { EconomicEvent } from "./contracts.ts";

/** Releases that vendors call by different names; the key is the name the alert keywords look for. */
const RELEASES: Record<string, RegExp> = {
  CPI: /\bCPI\b|consumer price index/i,
  Jobs: /\bnon-?farm\b|employment situation|\bunemployment rate\b/i,
  PPI: /\bPPI\b|producer price index/i,
  PCE: /\bPCE\b|personal income and outlays/i,
  GDP: /\bGDP\b|gross domestic product/i,
  "Retail Sales": /\bretail sales\b/i,
  FOMC: /\bFOMC\b|\bfed interest rate decision\b/i,
};

/** Vendors that only know when a release comes out: no forecast, no figures. */
export const DATES_ONLY_SOURCES: readonly string[] = ["openbb:fred", "bea", "federal_reserve"];

/** Which release comes out where and when, for example `CPI|united states|2027-01-13`; null for other events. */
export function releaseDay(title: string, country: string | null, day: string): string | null {
  const release = Object.entries(RELEASES).find(([, pattern]) => pattern.test(title));
  return release ? `${release[0]}|${(country ?? "").toLowerCase()}|${day}` : null;
}

/**
 * One calendar from several vendors, soonest first. The first vendor wins when two give the same title.
 * An event with only a date is left out when another vendor describes the same release.
 */
export function mergeEvents(events: EconomicEvent[]): EconomicEvent[] {
  /** The day of an event, as YYYY-MM-DD. */
  const day = (event: EconomicEvent) => event.ts.slice(0, 10);
  const detailed = events.filter((event) => !DATES_ONLY_SOURCES.includes(event.source));
  const covered = new Set(detailed.map((event) => releaseDay(event.title, event.country, day(event))));
  covered.delete(null);
  const merged = new Map<string, EconomicEvent>();
  for (const event of events) {
    const datesOnly = DATES_ONLY_SOURCES.includes(event.source);
    if (datesOnly && covered.has(releaseDay(event.title, event.country, day(event)))) continue;
    const key = `${day(event)}|${(event.country ?? "").toLowerCase()}|${event.title.toLowerCase()}`;
    if (!merged.has(key)) merged.set(key, event);
  }
  return [...merged.values()].sort((a, b) => a.ts.localeCompare(b.ts));
}
