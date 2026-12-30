/** Nasdaq's website calendars: earnings reports and economic events, one request per day. */
import { z } from "zod";
import type { EarningsEvent, EconomicEvent } from "../contracts.ts";
import { addDays, dayStart, isoOffset, NEW_YORK, wallClock, zonedTime } from "../vendor-times.ts";
import { fetchJson, parseAnswer, toNumber, VendorUnavailable } from "./http.ts";

const API = "https://api.nasdaq.com/api/calendar";
// The site answers only requests that look like they come from its own pages.
const HEADERS = {
  Accept: "application/json, text/plain, */*",
  Origin: "https://www.nasdaq.com",
  Referer: "https://www.nasdaq.com/",
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
  "Accept-Language": "en-US,en;q=0.7",
};

const cell = z.string().nullish();
const status = z.object({ bCodeMessage: z.array(z.object({ errorMessage: cell })).nullish() }).nullish();

const answerSchema = z.object({ data: z.unknown(), status });

/** The data of one day; a day without rows is an answer, an error message is not. */
async function askDay<T>(path: string, day: string, data: z.ZodType<T>): Promise<T | null> {
  const answer = await fetchJson("nasdaq", `${API}/${path}?date=${day}`, answerSchema, { headers: HEADERS });
  const error = answer.status?.bCodeMessage?.[0]?.errorMessage;
  // A day without events (a Sunday) is told with an error message.
  if (error && !error.includes("No record found")) throw new VendorUnavailable(`nasdaq: ${error}`);
  return answer.data == null ? null : parseAnswer("nasdaq", data, answer.data);
}

/** All the days from start to end, both included. */
function days(start: string, end: string): string[] {
  const list = [];
  for (let day = start; day <= end; day = addDays(day, 1)) list.push(day);
  return list;
}

const earningsData = z.object({
  asOf: z.string(),
  rows: z.array(z.object({ symbol: cell, eps: cell, epsForecast: cell, time: cell })).nullable(),
});

/** `"$2.36"` as 2.36 and `"($0.13)"` as -0.13. */
function money(value: string | null | undefined): number | null {
  return toNumber((value ?? "").replaceAll("$", "").replaceAll("(", "-").replaceAll(")", ""));
}

/** The companies that report between two days (`2027-01-05`), both included. */
export async function nasdaqEarnings(start: string, end: string): Promise<EarningsEvent[]> {
  const answers = await Promise.all(days(start, end).map((day) => askDay("earnings", day, earningsData)));
  return answers.flatMap((data) => {
    if (!data?.rows?.length) return [];
    const asOf = new Date(`${data.asOf.replace(/^\w+, /, "")} 00:00 UTC`);
    if (Number.isNaN(asOf.getTime())) throw new VendorUnavailable(`nasdaq: unreadable day ${data.asOf}`);
    return data.rows.flatMap((row) => {
      if (!row.symbol) return [];
      const ticker = row.symbol.toUpperCase();
      return [{
        kind: "earnings" as const,
        ts: isoOffset(asOf),
        title: `Earnings: ${ticker}`,
        ticker,
        importance: "high" as const,
        actual: money(row.eps),
        forecast: money(row.epsForecast),
        reporting_time: row.time ? row.time.replace("time-", "") : null,
        source: "openbb:nasdaq",
      }];
    });
  });
}

const economicData = z.object({
  rows: z
    .array(z.object({ gmt: cell, country: cell, eventName: cell, actual: cell, consensus: cell, previous: cell }))
    .nullable(),
});

/**
 * Economic events between two days. The day Nasdaq gives is the one after the release (checked on
 * 2026-12-23 against BEA and the Dallas Fed), so each day is asked one later and its events moved back.
 * The column is called "gmt" but holds New York time: CPI is at 08:30 there.
 */
export async function nasdaqEconomicEvents(start: string, end: string): Promise<EconomicEvent[]> {
  const asked = days(addDays(start, 1), addDays(end, 1));
  const answers = await Promise.all(asked.map((day) => askDay("economicevents", day, economicData)));
  return answers.flatMap((data, index) =>
    (data?.rows ?? []).flatMap((row) => {
      if (!row.eventName) return [];
      return [{
        ts: isoOffset(eventTime(asked[index] as string, row.gmt ?? "")),
        title: row.eventName.trim(),
        source: "openbb:nasdaq",
        country: row.country?.trim() || null,
        importance: null,
        actual: toNumber(row.actual),
        forecast: toNumber(row.consensus),
        previous: toNumber(row.previous),
      }];
    }),
  );
}

/** The release time of a row, one day before the day Nasdaq lists it on. */
function eventTime(listedOn: string, gmt: string): Date {
  const day = addDays(listedOn, -1);
  if (["All Day", "Tentative", "24H", ""].includes(gmt)) return dayStart(day);
  const clock = /^(\d\d):(\d\d)$/.exec(gmt);
  if (!clock) throw new VendorUnavailable(`nasdaq: unreadable time ${gmt}`);
  const listed = zonedTime(listedOn, Number(clock[1]), Number(clock[2]), NEW_YORK);
  // 00:00 UTC means "a day without a time", which stays one.
  if (listed.getUTCHours() === 0 && listed.getUTCMinutes() === 0) return dayStart(day);
  const local = wallClock(listed, NEW_YORK);
  return zonedTime(addDays(local.day, -1), local.hour, local.minute, NEW_YORK);
}
