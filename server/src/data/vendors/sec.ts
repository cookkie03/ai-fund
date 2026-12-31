/** SEC EDGAR: how to ask it, and the list of companies that file with it. */
import { z } from "zod";
import { fetchText, parseAnswer, parseJson, VendorRefused } from "./http.ts";

/** The text of a SEC document; `null` when it does not exist. The SEC answers only who says who they are. */
export async function secText(url: string, userAgent: string): Promise<string | null> {
  if (!userAgent.trim()) {
    throw new VendorRefused("sec: write who you are in Settings › Data › SEC user agent, the SEC requires it");
  }
  return fetchText(url, { headers: { "User-Agent": userAgent.trim() } });
}

/** A JSON document of the SEC, checked; `null` when it does not exist. */
export async function secJson<T extends z.ZodType>(url: string, schema: T, userAgent: string) {
  const text = await secText(url, userAgent);
  return text === null ? null : parseAnswer("sec", schema, parseJson("sec", text));
}

export type SecCompany = { ticker: string; cik: number; name: string };

const tickers = z.record(z.string(), z.object({ cik_str: z.number(), ticker: z.string(), title: z.string() }));
const DAY_MS = 86_400_000;
let companies: { at: number; list: SecCompany[] } | null = null;

/** Every listed company with its CIK number, read again after a day. */
export async function secCompanies(userAgent: string): Promise<SecCompany[]> {
  if (companies && Date.now() - companies.at < DAY_MS) return companies.list;
  const answer = await secJson("https://www.sec.gov/files/company_tickers.json", tickers, userAgent);
  const list = Object.values(answer ?? {}).map((row) => ({ ticker: row.ticker, cik: row.cik_str, name: row.title }));
  if (list.length === 0) throw new Error("The SEC list of companies is empty");
  companies = { at: Date.now(), list };
  return list;
}

/** The company with this ticker (`BRK.B` and `BRK-B` are the same), or `null`. */
export async function secCompany(symbol: string, userAgent: string): Promise<SecCompany | null> {
  const ticker = symbol.trim().toUpperCase().replaceAll(".", "-");
  return (await secCompanies(userAgent)).find((company) => company.ticker === ticker) ?? null;
}
