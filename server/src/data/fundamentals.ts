/** Financial statements as the `financials` rows store them: one list per line, newest period first. */
import { bySymbol, canonical, type DataAccount, orderFor, secUserAgent } from "./account.ts";
import type { Fundamentals, StatementRecord, StatementSet, StatementTable } from "./contracts.ts";
import { askInOrder, type VendorName } from "./routes.ts";
import { errorText } from "../log.ts";
import { secStatements, type Statements } from "./vendors/sec-statements.ts";
import { yahooStatements } from "./vendors/yahoo-statements.ts";
import { yahooProfile } from "./vendors/yahoo.ts";

export const MISSING = "missing: the vendor has no such statement";
const PERIODS = { annual: 5, quarterly: 8 };
const FUND_TYPES = ["ETF", "MUTUALFUND"];

/** `[{period_ending, a}, …]` as `{period_ending: [...], a: [...]}` without the lines that never have a value. */
export function statementTable(records: StatementRecord[], periods: number): StatementTable {
  const newest = [...records].sort((a, b) => b.period_ending.localeCompare(a.period_ending)).slice(0, periods);
  if (newest.length === 0) return MISSING;
  const table: Record<string, (number | string | null)[]> = {};
  for (const name of new Set(newest.flatMap((record) => Object.keys(record)))) {
    const values = newest.map((record) => record[name] ?? null);
    if (values.some((value) => value !== null)) table[name] = values;
  }
  return table;
}

/** The income statement, balance sheet and cash flow tables for annual or quarterly periods. */
function statementSet(statements: Statements | null, period: "annual" | "quarterly"): StatementSet {
  /** One statement as a table for the chosen period. */
  const table = (name: keyof StatementSet) => statementTable(statements?.[period][name] ?? [], PERIODS[period]);
  return {
    income_statement: table("income_statement"),
    balance_sheet: table("balance_sheet"),
    cash_flow: table("cash_flow"),
  };
}

/** True when the statements contain at least one record. */
const hasRecords = (statements: Statements | null) =>
  statements !== null &&
  [statements.annual, statements.quarterly].some((set) => Object.values(set).some((list) => list.length));

/** The statements of a symbol from the SEC or Yahoo, trying its other spellings. */
function fetchStatements(account: DataAccount, vendor: VendorName, symbol: string): Promise<Statements | null> {
  return bySymbol(account, vendor, symbol, null as Statements | null,
    (spelling) => vendor === "sec"
      ? secStatements(spelling, secUserAgent(account))
      : yahooStatements(spelling),
    (found) => !hasRecords(found));
}

/** Why there are no statements: a fund has none; anything else that Yahoo cannot type is a failure. */
async function noStatements(account: DataAccount, symbol: string): Promise<Fundamentals["data"]> {
  let type: string | null = null;
  try {
    const profile = await bySymbol(account, "yfinance", symbol, null, yahooProfile, (found) => !found?.issue_type);
    type = profile?.issue_type ?? null;
  } catch (error) {
    throw new Error(`No financial statements for ${symbol}, and its security type is unknown: ${errorText(error)}`);
  }
  if (!type) throw new Error(`No financial statements for ${symbol}, and its security type is unknown`);
  return FUND_TYPES.includes(type) ? { not_applicable: `${type}: a fund has no financial statements` } : {};
}

/** Annual and quarterly statements from one vendor: all of them, or an error. */
export async function fundamentals(account: DataAccount, symbol: string): Promise<Fundamentals> {
  const ticker = canonical(symbol);
  return askInOrder(orderFor(account, "fundamentals"), async (vendor) => {
    const statements = await fetchStatements(account, vendor, ticker);
    const source = `openbb:${vendor}`; // the stored source name from before OpenBB was replaced
    if (!hasRecords(statements)) return { source, data: await noStatements(account, ticker) };
    return { source, data: { annual: statementSet(statements, "annual"), quarterly: statementSet(statements, "quarterly") } };
  });
}
