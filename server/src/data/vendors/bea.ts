/** Bureau of Economic Analysis: the official dates of GDP, PCE and the trade balance. */
import { z } from "zod";
import type { EconomicEvent } from "../contracts.ts";
import { isoOffset } from "../vendor-times.ts";
import { fetchJson, VendorUnavailable } from "./http.ts";

const RELEASES = {
  "Gross Domestic Product": "GDP",
  "Personal Income and Outlays": "PCE (Personal Income and Outlays)",
  "U.S. International Trade in Goods and Services": "Trade Balance",
};

const releases = z.record(z.string(), z.unknown());
const release = z.object({ release_dates: z.array(z.iso.datetime({ offset: true })) });

/** The releases between two days (`2027-01-05`), both included. */
export async function beaEvents(start: string, end: string): Promise<EconomicEvent[]> {
  const answer = await fetchJson("bea", "https://apps.bea.gov/API/signup/release_dates.json", releases);
  return Object.entries(RELEASES).flatMap(([name, title]) => {
    const found = release.safeParse(answer[name]);
    if (!found.success) throw new VendorUnavailable(`bea changed its format at ${name}`);
    return found.data.release_dates.flatMap((text) => {
      const ts = isoOffset(new Date(text));
      if (ts.slice(0, 10) < start || ts.slice(0, 10) > end) return [];
      const event: EconomicEvent = {
        ts, title, source: "bea", country: "United States",
        importance: null, actual: null, forecast: null, previous: null,
      };
      return [event];
    });
  });
}
