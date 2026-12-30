/** Financial statements from Yahoo, for when the SEC cannot answer or has been deselected. */
import type { StatementRecord } from "../contracts.ts";
import { yahooTimeSeries } from "./yahoo.ts";
import type { Statements } from "./sec-statements.ts";

// Yahoo's name (as snake_case): the name the stored statements use, where the two differ.
const RENAMES: Record<string, Record<string, string>> = {
  financials: {
    selling_general_and_administration: "selling_general_and_admin_expense",
    research_and_development: "research_and_development_expense",
    pretax_income: "total_pre_tax_income",
    net_income_common_stockholders: "net_income_attributable_to_common_shareholders",
    basic_average_shares: "weighted_average_basic_shares_outstanding",
    diluted_average_shares: "weighted_average_diluted_shares_outstanding",
    basic_eps: "basic_earnings_per_share",
    diluted_eps: "diluted_earnings_per_share",
  },
  "balance-sheet": {
    other_short_term_investments: "short_term_investments",
    receivables: "net_receivables",
    inventory: "inventories",
    current_assets: "total_current_assets",
    gross_ppe: "plant_property_equipment_gross",
    net_ppe: "plant_property_equipment_net",
    stockholders_equity: "total_common_equity",
    total_equity_gross_minority_interest: "total_equity_non_controlling_interests",
  },
  "cash-flow": {
    purchase_of_ppe: "investments_in_property_plant_and_equipment",
    common_stock_issuance: "issuance_of_common_equity",
    common_stock_payments: "repurchase_of_common_equity",
    payment_of_dividends: "cash_dividends_paid",
    changes_in_cash: "net_change_in_cash_and_equivalents",
  },
};

/** `netPPE` as `net_ppe`, `basicEPS` as `basic_eps`. */
function snakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").toLowerCase();
}

/** The Yahoo statement rows with our field names, newest first. */
async function records(symbol: string, type: "annual" | "quarterly", module: keyof typeof RENAMES & string) {
  const rows = await yahooTimeSeries(symbol, type, module);
  const renames = RENAMES[module] as Record<string, string>;
  return rows.map((row) => {
    const record: StatementRecord = { period_ending: row.date.toISOString().slice(0, 10) };
    for (const [name, value] of Object.entries(row)) {
      if (["date", "TYPE", "periodType"].includes(name) || typeof value !== "number") continue;
      const ours = snakeCase(name);
      record[renames[ours] ?? ours] = value;
    }
    return record;
  }).sort((a, b) => b.period_ending.localeCompare(a.period_ending));
}

/** The statements Yahoo has (about 4 years and 5 quarters), newest first; empty for a fund. */
export async function yahooStatements(symbol: string): Promise<Statements> {
  /** The three statements of a symbol, for annual or quarterly periods. */
  const all = async (type: "annual" | "quarterly") => ({
    income_statement: await records(symbol, type, "financials"),
    balance_sheet: await records(symbol, type, "balance-sheet"),
    cash_flow: await records(symbol, type, "cash-flow"),
  });
  return { annual: await all("annual"), quarterly: await all("quarterly") };
}
