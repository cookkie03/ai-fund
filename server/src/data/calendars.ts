/** Earnings dates and the economic calendar, merged from the account's vendors. */
import { canonical, type DataAccount, orderFor, today } from "./account.ts";
import type { EarningsEvent, EconomicEvent } from "./contracts.ts";
import { mergeEvents } from "./economic-calendar.ts";
import { askInOrder, type VendorName } from "./routes.ts";
import { addDays } from "./vendor-times.ts";
import { errorText, logger } from "../log.ts";
import { beaEvents } from "./vendors/bea.ts";
import { fomcEvents } from "./vendors/federal-reserve.ts";
import { fredReleaseEvents } from "./vendors/fred.ts";
import { nasdaqEarnings, nasdaqEconomicEvents } from "./vendors/nasdaq.ts";

const log = logger("data.calendar");
// The official calendars are asked further ahead: a monthly release is often weeks away.
const OFFICIAL_DAYS_AHEAD = 45;
const FRED_RELEASES: Record<number, string> = {
  10: "CPI",
  50: "Nonfarm Payrolls and Unemployment Rate",
  46: "PPI",
  9: "Retail Sales",
};

/** The release dates from FRED; throws only when every release fails. */
async function fredEvents(start: string, end: string): Promise<EconomicEvent[]> {
  const events: EconomicEvent[] = [];
  const failures: string[] = [];
  for (const [id, title] of Object.entries(FRED_RELEASES)) {
    try {
      events.push(...await fredReleaseEvents(Number(id), title, start, end));
    } catch (error) {
      failures.push(`${title}: ${errorText(error)}`);
    }
  }
  if (failures.length === Object.keys(FRED_RELEASES).length) throw new Error(failures.join("; "));
  if (failures.length) log.warning(`FRED releases missing: ${failures.join("; ")}`);
  return events;
}

/** The economic events of one vendor; official sources are read at least a minimum number of days ahead. */
function vendorEvents(vendor: VendorName, start: string, end: string): Promise<EconomicEvent[]> {
  if (vendor === "nasdaq") return nasdaqEconomicEvents(start, end);
  const minimum = addDays(start, OFFICIAL_DAYS_AHEAD);
  const further = end > minimum ? end : minimum;
  if (vendor === "fred") return fredEvents(start, further);
  if (vendor === "bea") return beaEvents(start, further);
  return fomcEvents(start, further);
}

/** Economic events from every vendor of the account; one that fails does not stop the others. */
export async function economicCalendar(
  account: DataAccount,
  start: string = today(),
  end: string = addDays(start, 7),
): Promise<(EconomicEvent & { kind: "macro" })[]> {
  const events: EconomicEvent[] = [];
  const failures: string[] = [];
  for (const vendor of orderFor(account, "macro_calendar")) {
    try {
      events.push(...await vendorEvents(vendor, start, end));
    } catch (error) {
      log.warning(`Economic calendar of ${vendor} failed: ${errorText(error)}`);
      failures.push(`${vendor}: ${errorText(error)}`);
    }
  }
  if (failures.length && !events.length) throw new Error(`Economic calendar unavailable: ${failures.join("; ")}`);
  return mergeEvents(events).map((event) => ({ ...event, kind: "macro" as const }));
}

/** When the given companies report in the next 14 days. */
export async function earningsCalendar(account: DataAccount, tickers: string[]): Promise<EarningsEvent[]> {
  const wanted = new Set(tickers.map(canonical));
  const events = await askInOrder(orderFor(account, "earnings_calendar"), () =>
    nasdaqEarnings(today(), addDays(today(), 14)));
  return events.filter((event) => wanted.has(event.ticker));
}
