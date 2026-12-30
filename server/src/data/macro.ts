/** The macro basket (inflation, jobs, rates, GDP, exchange rates) as `macro_series` values. */
import { type DataAccount, orderFor, today } from "./account.ts";
import type { MacroPoint } from "./contracts.ts";
import type { VendorName } from "./routes.ts";
import { addDays, dayStart } from "./vendor-times.ts";
import { errorText, logger } from "../log.ts";
import { fedFundsRate, type TreasuryRates, treasuryRates } from "./vendors/federal-reserve.ts";
import { fredSeries } from "./vendors/fred.ts";
import { type OecdSeries, oecdSeries } from "./vendors/oecd.ts";
import { yahooFxCloses } from "./vendors/yahoo.ts";

const log = logger("data.macro");
const HISTORY_DAYS = 3 * 365;

type Series = {
  fred: { id: string; units?: "pc1" };
  oecd?: OecdSeries;
  fedFunds?: true;
  treasury?: "month_3" | "year_2" | "year_10" | "year_30";
};

const BASKET: Record<string, Series> = {
  CPI: { fred: { id: "CPIAUCSL", units: "pc1" }, oecd: "cpi" },
  CORE_CPI: { fred: { id: "CPILFESL", units: "pc1" }, oecd: "core_cpi" },
  UNRATE: { fred: { id: "UNRATE" }, oecd: "unemployment" },
  FEDFUNDS: { fred: { id: "DFF" }, fedFunds: true },
  DGS3M: { fred: { id: "DGS3MO" }, treasury: "month_3" },
  DGS2: { fred: { id: "DGS2" }, treasury: "year_2" },
  DGS10: { fred: { id: "DGS10" }, treasury: "year_10" },
  DGS30: { fred: { id: "DGS30" }, treasury: "year_30" },
  GDPC1: { fred: { id: "GDPC1" }, oecd: "gdp" },
};
const PAIRS = ["EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD"];

type Value = { date: string; value: number };

/** The vendors that have a series, in the account's order; the keyless ones are always tried at the end. */
function vendorsFor(account: DataAccount, series: Series): VendorName[] {
  const serves: VendorName[] = [];
  if (account.credentials.fred_api_key) serves.push("fred");
  if (series.oecd) serves.push("oecd");
  if (series.fedFunds || series.treasury) serves.push("federal_reserve");
  const chosen = orderFor(account, "macro_series").filter((vendor) => serves.includes(vendor));
  return [...new Set([...chosen, ...serves.filter((vendor) => vendor !== "fred")])];
}

/** The history of one macro series from one vendor. */
async function values(
  account: DataAccount,
  series: Series,
  vendor: VendorName,
  treasury: () => Promise<TreasuryRates[]>,
): Promise<Value[]> {
  const start = addDays(today(), -HISTORY_DAYS);
  if (vendor === "fred") {
    return fredSeries(series.fred.id, start, account.credentials.fred_api_key ?? "", series.fred.units);
  }
  if (vendor === "oecd") return oecdSeries(series.oecd as OecdSeries, start);
  if (series.fedFunds) {
    return (await fedFundsRate(start, today())).map((row) => ({ date: row.date, value: row.rate }));
  }
  const column = series.treasury as NonNullable<Series["treasury"]>;
  return (await treasury()).flatMap((row) => {
    const value = row[column];
    return value === null ? [] : [{ date: row.date, value }];
  });
}

/** One series from the first vendor that has values; an error when vendors failed and none had any. */
async function oneSeries(
  account: DataAccount,
  seriesId: string,
  treasury: () => Promise<TreasuryRates[]>,
): Promise<MacroPoint[]> {
  const series = BASKET[seriesId];
  if (!series) throw new Error(`Unknown macro series: ${seriesId}`);
  let failure: unknown = null;
  for (const vendor of vendorsFor(account, series)) {
    try {
      const found = await values(account, series, vendor, treasury);
      if (found.length) {
        return found.map((row) => ({
          series_id: seriesId, ts: `${row.date}T00:00:00Z`, value: row.value, source: `openbb:${vendor}`,
        }));
      }
    } catch (error) {
      log.warning(`${seriesId} from ${vendor} failed: ${errorText(error)}`);
      failure = error;
    }
  }
  if (failure !== null) throw failure;
  return [];
}

/** The latest close of each pair, as series `FX_EURUSD` and so on. */
async function exchangeRates(account: DataAccount): Promise<MacroPoint[]> {
  const vendor = orderFor(account, "fx")[0];
  const rows: MacroPoint[] = [];
  for (const pair of PAIRS) {
    try {
      const closes = await yahooFxCloses(pair, dayStart(addDays(today(), -3)), dayStart(today()));
      const last = closes.at(-1);
      if (last) rows.push({ series_id: `FX_${pair}`, ts: last.ts, value: last.close, source: `openbb:${vendor}` });
    } catch (error) {
      log.warning(`Exchange rate ${pair} failed: ${errorText(error)}`);
    }
  }
  return rows;
}

/** The whole basket with the 10-year minus 2-year spread and the exchange rates, or one series. */
export async function macroSeries(account: DataAccount, seriesId?: string): Promise<MacroPoint[]> {
  let asked: Promise<TreasuryRates[]> | null = null; // one request serves the four maturities
  /** The treasury rates, fetched only the first time they are asked for. */
  const treasury = () => (asked ??= treasuryRates(addDays(today(), -HISTORY_DAYS), today()));
  if (seriesId) return oneSeries(account, seriesId, treasury);
  const rows: MacroPoint[] = [];
  const failures: string[] = [];
  for (const id of Object.keys(BASKET)) {
    try {
      rows.push(...await oneSeries(account, id, treasury));
    } catch (error) {
      failures.push(`${id}: ${errorText(error)}`);
    }
  }
  /** The last stored value of a macro series, or undefined. */
  const latest = (id: string) => rows.filter((row) => row.series_id === id).at(-1)?.value;
  const long = latest("DGS10");
  const short = latest("DGS2");
  if (long !== undefined && short !== undefined) {
    rows.push({ series_id: "T10Y2Y", ts: today(), value: long - short, source: "openbb:computed" });
  }
  rows.push(...await exchangeRates(account));
  if (!rows.length) throw new Error(`Macro series unavailable: ${failures.join("; ")}`);
  if (failures.length) log.warning(`Macro series missing: ${failures.join("; ")}`);
  return rows;
}
