/** OECD: US inflation, unemployment and real GDP, from its keyless SDMX service. */
import { fetchText, toNumber, VendorUnavailable } from "./http.ts";

const API = "https://sdmx.oecd.org/public/rest/data";
// OECD answers HTTP 500 to Node's own "Accept-Language: *" on the longer series.
const CSV = { Accept: "application/vnd.sdmx.data+csv; charset=utf-8", "Accept-Language": "en" };

export type OecdSeries = "cpi" | "core_cpi" | "unemployment" | "gdp";

// The key of each series; CPI is the change from a year before, GDP is in millions of dollars (PPP, real).
const PATHS: Record<OecdSeries, string> = {
  cpi: "OECD.SDD.TPS,DSD_PRICES@DF_PRICES_ALL,1.0/USA.M.N.CPI.PA._T.N.",
  core_cpi: "OECD.SDD.TPS,DSD_PRICES@DF_PRICES_ALL,1.0/USA.M.N.CPI.PA._TXCP01_NRG.N.",
  unemployment: "OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M,1.0/USA..._Z.N._T.Y_GE15..M", // not seasonally adjusted
  gdp: "OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA,1.1/Q..USA.S1..B1GQ._Z...USD_PPP.LR.LA.T0102",
};

/** `2026-11` or `2026-Q3` as the first day of the month or quarter. */
function firstDay(period: string): string {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) return `${quarter[1]}-${String(Number(quarter[2]) * 3 - 2).padStart(2, "0")}-01`;
  if (/^\d{4}-\d\d$/.test(period)) return `${period}-01`;
  throw new VendorUnavailable(`oecd: unreadable period ${period}`);
}

/** One series from a day on, oldest first: percent, or billions of dollars for GDP. */
export async function oecdSeries(series: OecdSeries, start: string): Promise<{ date: string; value: number }[]> {
  const from = series === "gdp" ? start : start.slice(0, 7);
  const csv = await fetchText(`${API}/${PATHS[series]}?startPeriod=${from}`, { headers: CSV, timeoutMs: 40_000 });
  if (csv === null) return []; // "NoRecordsFound"
  const [header = [], ...rows] = csv.trim().split(/\r?\n/).map((line) => line.split(","));
  const period = header.indexOf("TIME_PERIOD");
  const observed = header.indexOf("OBS_VALUE");
  if (period < 0 || observed < 0) throw new VendorUnavailable("oecd changed the format of its CSV");
  return rows
    .flatMap((cells) => {
      const date = firstDay(cells[period] ?? "");
      const value = toNumber(cells[observed]);
      if (value === null || date < start) return [];
      return [{ date, value: series === "gdp" ? value / 1000 : value }];
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}
