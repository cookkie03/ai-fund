/** Short view of the stored financial statements: the key lines an agent reads, same names for every vendor. */
import type { DataRow } from "../tools/market-data.ts";

// The database keeps more periods (data/fundamentals.ts); an agent reads these.
const PERIODS_SHOWN = { annual: 3, quarterly: 5 };

const FOREIGN_COMPANY =
  "The SEC has statements of US filers only: for a foreign company set data.vendor.fundamentals to yfinance";

// our name: (SEC name, Yahoo name). Both vendors give payments (capital expenditure, dividends...) as negative numbers.
const KEY_LINES: Record<string, Record<string, string[]>> = {
  income_statement: {
    revenue: ["total_revenue"],
    gross_profit: ["total_gross_profit", "gross_profit"],
    operating_income: ["total_operating_income", "operating_income"],
    interest_expense: ["total_interest_expense", "interest_expense"],
    net_income: ["net_income"],
    diluted_eps: ["diluted_eps", "diluted_earnings_per_share"],
    diluted_shares: ["weighted_ave_diluted_shares_os", "weighted_average_diluted_shares_outstanding"],
  },
  balance_sheet: {
    cash: ["cash_and_equivalents", "cash_and_cash_equivalents"],
    short_term_investments: ["short_term_investments"],
    current_assets: ["total_current_assets"],
    total_assets: ["total_assets"],
    current_liabilities: ["total_current_liabilities", "current_liabilities"],
    short_term_debt: ["short_term_debt", "current_debt"],
    current_part_of_long_term_debt: ["current_portion_of_long_term_debt"], // Yahoo: inside short_term_debt
    long_term_debt: ["long_term_debt"],
    total_liabilities: ["total_liabilities", "total_liabilities_net_minority_interest"],
    equity: ["total_equity", "total_common_equity"],
  },
  cash_flow: {
    operating_cash_flow: ["net_cash_from_operating_activities", "operating_cash_flow"],
    capital_expenditure: ["purchase_of_plant_property_and_equipment", "capital_expenditure"],
    dividends_paid: ["payment_of_dividends", "cash_dividends_paid"],
    buybacks: ["repurchase_of_common_equity"],
  },
};

type Table = Record<string, (number | string | null)[]>;

/** The key lines of one statement; the ones the company did not report are listed by name. */
function keyLines(statement: string, table: Table, shown: number): DataRow {
  const summary: Record<string, unknown> = { period_ending: table.period_ending!.slice(0, shown) };
  if (table.reported_currency) summary.currency = table.reported_currency[0];
  const notReported: string[] = [];
  for (const [name, vendorNames] of Object.entries(KEY_LINES[statement]!)) {
    const theirs = vendorNames.find((vendorName) => table[vendorName]);
    const values = theirs ? table[theirs]!.slice(0, shown) : [];
    if (values.some((value) => value !== null)) summary[name] = values;
    else notReported.push(name);
  }
  const operating = summary.operating_cash_flow as (number | null)[] | undefined;
  const capital = summary.capital_expenditure as (number | null)[] | undefined;
  if (operating && capital) {
    summary.free_cash_flow = operating.map((cash, index) => {
      const spent = capital[index] ?? null;
      return cash === null || spent === null ? null : cash + spent;
    });
  }
  if (notReported.length) summary.not_reported = notReported;
  return summary;
}

/** What the `financials` tool answers from the stored rows, newest first. */
export function summarizeStatements(symbol: string, rows: DataRow[]): DataRow {
  const row = rows[0];
  if (!row) return { symbol, missing: `no financial statements for this ticker. ${FOREIGN_COMPANY}` };
  const answer: DataRow = { symbol: row.symbol, source: row.source, fetched_at: row.fetched_at, stale: row.stale };
  const data = row.data as Record<string, any>;
  if ("not_applicable" in data) return { ...answer, ...data };
  if (!("annual" in data)) { // saved when this table held the market capitalisation only
    const reason = row.stale ? `. The last download failed. ${FOREIGN_COMPANY}` : "";
    return { ...answer, missing: `statements not downloaded yet${reason}` };
  }
  for (const [period, shown] of Object.entries(PERIODS_SHOWN)) {
    answer[period] = Object.fromEntries(Object.entries(data[period] as Record<string, Table | string>)
      .map(([name, table]) => [name, typeof table === "string" ? table : keyLines(name, table, shown)]));
  }
  return answer;
}
