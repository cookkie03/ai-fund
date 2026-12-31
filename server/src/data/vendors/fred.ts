/** FRED, the St. Louis Fed: macro series (official API, needs a key) and release dates (public calendar). */
import { z } from "zod";
import type { EconomicEvent } from "../contracts.ts";
import { CHICAGO, isoOffset, zonedTime } from "../vendor-times.ts";
import { fetchJson, toNumber, VendorRefused, VendorUnavailable } from "./http.ts";

const observations = z.object({ observations: z.array(z.object({ date: z.string(), value: z.string() })) });

/** The values of a series from a day on; `units` "pc1" is the percent change from a year before. */
export async function fredSeries(
  seriesId: string,
  start: string,
  apiKey: string,
  units?: "pc1",
): Promise<{ date: string; value: number }[]> {
  if (!apiKey) throw new VendorRefused("fred: the fred_api_key is missing");
  const query = new URLSearchParams({ series_id: seriesId, observation_start: start, file_type: "json" });
  if (units) query.set("units", units);
  query.set("api_key", apiKey);
  const url = `https://api.stlouisfed.org/fred/series/observations?${query}`;
  let answer;
  try {
    answer = await fetchJson("fred", url, observations);
  } catch (error) {
    // FRED answers 400 to a key it does not know, and to nothing else we send.
    if (error instanceof VendorUnavailable && error.message.endsWith("HTTP 400")) {
      throw new VendorRefused("fred: the fred_api_key was refused");
    }
    throw error;
  }
  return answer.observations.flatMap((row) => {
    const value = toNumber(row.value); // "." marks a day without a value
    return value === null ? [] : [{ date: row.date, value }];
  });
}

const calendar = z.object({ pager: z.string(), ptic: z.number() });
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
  "October", "November", "December"];

/** The planned times of one release (10 is CPI) between two days; the site shows US Central time. */
export async function fredReleaseEvents(
  releaseId: number,
  title: string,
  start: string,
  end: string,
): Promise<EconomicEvent[]> {
  const query = new URLSearchParams({ po: "1", ptic: "0", vs: start, ve: end, rid: String(releaseId) });
  const answer = await fetchJson("fred", `https://fred.stlouisfed.org/releases/calendar?${query}`, calendar);
  if (answer.ptic === 0) return [];
  const events: EconomicEvent[] = [];
  let day = "";
  let time = { hour: 0, minute: 0 };
  for (const [, row = ""] of answer.pager.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const header = /(\w+) (\d\d), (\d{4})<\/span>/.exec(row);
    if (header) {
      const month = String(MONTHS.indexOf(header[1] as string) + 1).padStart(2, "0");
      day = `${header[3]}-${month}-${header[2]}`;
      time = { hour: 0, minute: 0 };
      continue;
    }
    if (!row.includes("/release?rid=")) continue;
    const clock = /(\d{1,2}):(\d\d) (am|pm)/.exec(row);
    if (clock) time = { hour: (Number(clock[1]) % 12) + (clock[3] === "pm" ? 12 : 0), minute: Number(clock[2]) };
    events.push({
      ts: isoOffset(zonedTime(day, time.hour, time.minute, CHICAGO)),
      title,
      source: "openbb:fred",
      country: "United States",
      importance: null,
      actual: null,
      forecast: null,
      previous: null,
    });
  }
  if (events.length === 0) throw new VendorUnavailable("fred changed the format of its release calendar");
  return events;
}
