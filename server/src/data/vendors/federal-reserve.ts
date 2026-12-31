/** The Federal Reserve: the fed funds rate (New York Fed), Treasury yields (H.15) and FOMC times. */
import { z } from "zod";
import type { EconomicEvent } from "../contracts.ts";
import { isoOffset, NEW_YORK, zonedTime } from "../vendor-times.ts";
import { fetchJson, fetchText, toNumber, VendorUnavailable } from "./http.ts";

const effr = z.object({ refRates: z.array(z.object({ effectiveDate: z.string(), percentRate: z.number() })) });

/** The effective federal funds rate in percent, oldest first. */
export async function fedFundsRate(start: string, end: string): Promise<{ date: string; rate: number }[]> {
  const url = `https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json?startDate=${start}&endDate=${end}`;
  const answer = await fetchJson("federal_reserve", url, effr);
  return answer.refRates
    .map((row) => ({ date: row.effectiveDate, rate: row.percentRate }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

const MATURITIES = {
  month_3: "RIFLGFCM03_N.B",
  year_2: "RIFLGFCY02_N.B",
  year_10: "RIFLGFCY10_N.B",
  year_30: "RIFLGFCY30_N.B",
} as const;

export type TreasuryRates = { date: string } & Record<keyof typeof MATURITIES, number | null>;

/** Constant maturity Treasury yields in percent between two days, oldest first. */
export async function treasuryRates(start: string, end: string): Promise<TreasuryRates[]> {
  /** Turns YYYY-MM-DD into the American MM/DD/YYYY. */
  const usDate = (day: string) => `${day.slice(5, 7)}/${day.slice(8)}/${day.slice(0, 4)}`;
  const query = new URLSearchParams({
    rel: "H15",
    series: "bf17364827e38702b42a58cf8eaa3f78",
    from: usDate(start),
    to: usDate(end),
    filetype: "csv",
    label: "include",
    layout: "seriescolumn",
    type: "package",
  });
  const csv = await fetchText(`https://www.federalreserve.gov/datadownload/Output.aspx?${query}`);
  const lines = (csv ?? "").split(/\r?\n/).map((line) => line.split(",").map((cell) => cell.replaceAll('"', "")));
  const header = lines.findIndex((cells) => cells[0] === "Time Period");
  const columns = lines[header];
  if (!columns || Object.values(MATURITIES).some((id) => !columns.includes(id))) {
    throw new VendorUnavailable("federal_reserve changed the format of the H.15 file");
  }
  return lines.slice(header + 1).flatMap((cells) => {
    if (!/^\d{4}-\d\d-\d\d$/.test(cells[0] ?? "")) return [];
    /** The rate of one maturity in the current row, or null. */
    const rate = (name: keyof typeof MATURITIES) => toNumber(cells[columns.indexOf(MATURITIES[name])]); // "ND" is null
    const row: TreasuryRates = {
      date: cells[0] as string,
      month_3: rate("month_3"),
      year_2: rate("year_2"),
      year_10: rate("year_10"),
      year_30: rate("year_30"),
    };
    return [row];
  });
}

// Entries without a type (the file has some empty ones) are not FOMC events.
const fedCalendar = z.object({ events: z.array(z.record(z.string(), z.unknown())) });
const fomc = z.object({ title: z.string(), time: z.string(), month: z.string(), days: z.string() });

/** Official times of the FOMC decisions, press conferences and minutes between two days. */
export async function fomcEvents(start: string, end: string): Promise<EconomicEvent[]> {
  const answer = await fetchJson("federal_reserve", "https://www.federalreserve.gov/json/calendar.json", fedCalendar);
  return answer.events.flatMap((entry) => {
    if (entry.type !== "FOMC") return [];
    // {"month": "2026-12", "days": "9", "time": "2:00 p.m."}, in New York time
    const item = fomc.safeParse(entry);
    const clock = item.success ? /^(\d{1,2}):(\d\d) ([ap])\.?m\.?$/.exec(item.data.time) : null;
    if (!item.success || !clock) throw new VendorUnavailable("federal_reserve changed the format of its calendar");
    const hour = (Number(clock[1]) % 12) + (clock[3] === "p" ? 12 : 0);
    const day = `${item.data.month}-${item.data.days.padStart(2, "0")}`;
    const ts = isoOffset(zonedTime(day, hour, Number(clock[2]), NEW_YORK));
    if (ts.slice(0, 10) < start || ts.slice(0, 10) > end) return [];
    return [{
      ts,
      title: item.data.title.trim(),
      source: "federal_reserve",
      country: "United States",
      importance: null,
      actual: null,
      forecast: null,
      previous: null,
    }];
  });
}
