/** Financial statements from the XBRL facts companies file with the SEC. */
import { z } from "zod";
import type { StatementRecord } from "../contracts.ts";
import { secCompany, secJson } from "./sec.ts";

type Unit = "money" | "shares" | "per_share";
type Line = { tags: string[]; unit?: Unit; paid?: true };
type Statement = "income_statement" | "balance_sheet" | "cash_flow";

// Our line: the XBRL tags that can hold it, the first with a value wins. "ifrs:" tags are for foreign filers.
const LINES: Record<Statement, Record<string, Line>> = {
  income_statement: {
    total_revenue: { tags: ["SalesRevenueNet", "Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax",
      "SalesRevenueGoodsNet", "RevenueFromContractWithCustomerIncludingAssessedTax", "ifrs:Revenue",
      "ifrs:RevenueFromContractsWithCustomers", "SalesRevenueServicesNet", "RevenuesNetOfInterestExpense"] },
    total_gross_profit: { tags: ["GrossProfit", "ifrs:GrossProfit"] },
    total_operating_income: { tags: ["OperatingIncomeLoss", "ifrs:ProfitLossFromOperatingActivities",
      "IncomeLossFromContinuingOperationsBeforeInterestExpenseInterestIncomeIncomeTaxesExtraordinaryItemsNoncontrollingInterestsNet",
      "ifrs:OperatingProfit"] },
    total_interest_expense: { tags: ["InterestExpenseOperating", "InterestExpense", "ifrs:InterestExpense",
      "InterestExpenseDebt", "ifrs:FinanceCosts"] },
    net_income: { tags: ["ProfitLoss", "ifrs:ProfitLoss", "NetIncomeLoss",
      "ifrs:ProfitLossAttributableToOwnersOfParent",
      "IncomeLossIncludingPortionAttributableToNoncontrollingInterest"] },
    weighted_ave_diluted_shares_os: { tags: ["WeightedAverageNumberOfDilutedSharesOutstanding",
      "ifrs:AdjustedWeightedAverageShares"], unit: "shares" },
    diluted_eps: { tags: ["EarningsPerShareDiluted", "ifrs:DilutedEarningsLossPerShare"], unit: "per_share" },
  },
  balance_sheet: {
    cash_and_equivalents: { tags: ["CashAndCashEquivalentsAtCarryingValue",
      "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents", "ifrs:CashAndCashEquivalents", "Cash",
      "ifrs:Cash"] },
    short_term_investments: { tags: ["MarketableSecuritiesCurrent", "ShortTermInvestments",
      "AvailableForSaleSecuritiesCurrent", "AvailableForSaleSecuritiesDebtSecuritiesCurrent",
      "ifrs:OtherCurrentFinancialAssets"] },
    total_current_assets: { tags: ["AssetsCurrent", "ifrs:CurrentAssets"] },
    total_assets: { tags: ["Assets", "ifrs:Assets"] },
    short_term_debt: { tags: ["ShortTermBorrowings", "CommercialPaper", "ShortTermDebtCurrent",
      "ifrs:ShorttermBorrowings"] },
    current_portion_of_long_term_debt: { tags: ["LongTermDebtCurrent", "CurrentPortionOfLongTermDebt",
      "ifrs:CurrentPortionOfLongtermBorrowings"] },
    total_current_liabilities: { tags: ["LiabilitiesCurrent", "ifrs:CurrentLiabilities"] },
    long_term_debt: { tags: ["LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations",
      "ifrs:Borrowings", "ifrs:NoncurrentBorrowings"] },
    total_liabilities: { tags: ["Liabilities", "ifrs:Liabilities"] },
    total_common_equity: { tags: ["ifrs:EquityAttributableToOwnersOfParent"] },
    total_equity: { tags: ["StockholdersEquity", "ifrs:EquityAttributableToOwnersOfParent"] },
  },
  cash_flow: {
    net_cash_from_operating_activities: { tags: ["NetCashProvidedByUsedInOperatingActivities",
      "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
      "ifrs:CashFlowsFromUsedInOperatingActivities"] },
    purchase_of_plant_property_and_equipment: { tags: ["PaymentsToAcquirePropertyPlantAndEquipment",
      "PaymentsToAcquireProductiveAssets",
      "ifrs:PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities"], paid: true },
    payment_of_dividends: { tags: ["PaymentsOfDividends", "PaymentsOfDividendsCommonStock",
      "PaymentsOfOrdinaryDividends", "ifrs:DividendsPaid", "ifrs:DividendsPaidClassifiedAsFinancingActivities",
      "DividendsCommonStockCash"], paid: true },
    repurchase_of_common_equity: { tags: ["PaymentsForRepurchaseOfCommonStock", "PaymentsForRepurchaseOfEquity",
      "ifrs:PaymentsToAcquireOrRedeemEntitysShares"], paid: true },
  },
};

const fact = z.object({
  start: z.string().optional(),
  end: z.string(),
  val: z.number(),
  form: z.string(),
  filed: z.string(),
});
const concept = z.object({ units: z.record(z.string(), z.array(fact)) });
const companyFacts = z.object({ facts: z.record(z.string(), z.record(z.string(), concept)) });
type Facts = z.output<typeof companyFacts>["facts"];
type Fact = z.output<typeof fact>;

// Reports only: 8-K press releases repeat figures that may still change.
const REPORTS = /^(10-K|10-Q|20-F|40-F|6-K)(\/A)?$/;
const ANNUAL_REPORTS = /^(10-K|20-F|40-F)(\/A)?$/;

/** The number of days between two dates. */
function days(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

/** True when the reported figure covers about one quarter. */
const isQuarter = (row: Fact) => row.start !== undefined && days(row.start, row.end) >= 80 && days(row.start, row.end) <= 100;
/** True when the reported figure covers about one year. */
const isYear = (row: Fact) => row.start !== undefined && days(row.start, row.end) >= 340 && days(row.start, row.end) <= 380;

/** The facts of a tag in one unit, one per period: the latest filing wins. */
function factsOf(facts: Facts, tag: string, unit: string): Fact[] {
  const [taxonomy, name] = tag.startsWith("ifrs:") ? ["ifrs-full", tag.slice(5)] : ["us-gaap", tag];
  const byPeriod = new Map<string, Fact>();
  for (const row of facts[taxonomy as string]?.[name as string]?.units[unit] ?? []) {
    if (!REPORTS.test(row.form)) continue;
    const key = `${row.start ?? ""}|${row.end}`;
    const known = byPeriod.get(key);
    if (!known || row.filed > known.filed) byPeriod.set(key, row);
  }
  return [...byPeriod.values()];
}

/** The currency the company reports in: the one of its total assets, US dollars when there are several. */
function reportingCurrency(facts: Facts): string {
  const units = Object.keys(facts["us-gaap"]?.Assets?.units ?? facts["ifrs-full"]?.Assets?.units ?? {});
  return units.includes("USD") ? "USD" : (units.find((unit) => /^[A-Z]{3}$/.test(unit)) ?? "USD");
}

/**
 * One quarter: the filed three months, or the year-to-date figure minus the one a quarter before. An
 * average share count cannot be subtracted: the fourth quarter gets the one of the year, as before.
 */
function quarterValue(rows: Fact[], end: string, unit: Unit): number | undefined {
  const direct = rows.find((row) => row.end === end && isQuarter(row));
  if (direct) return direct.val;
  if (unit === "shares") return rows.find((row) => row.end === end && isYear(row))?.val;
  for (const total of rows.filter((row) => row.end === end && row.start !== undefined)) {
    const before = rows.find(
      (row) => row.start === total.start && days(row.end, end) >= 80 && days(row.end, end) <= 100,
    );
    if (before) return total.val - before.val;
  }
  return undefined;
}

/** The value of one statement line for the period ending on `end`, or null. */
function lineValue(facts: Facts, line: Line, currency: string, end: string, annual: boolean): number | null {
  const unit = line.unit === "shares" ? "shares" : line.unit === "per_share" ? `${currency}/shares` : currency;
  for (const tag of line.tags) {
    const rows = factsOf(facts, tag, unit);
    const flow = rows.some((row) => row.start !== undefined);
    let value: number | undefined;
    if (!flow) value = rows.find((row) => row.end === end)?.val;
    else if (annual) value = rows.find((row) => row.end === end && isYear(row))?.val;
    else value = quarterValue(rows, end, line.unit ?? "money");
    if (value !== undefined) return line.paid && value !== 0 ? -value : value;
  }
  return null;
}

/** The last days of the newest 5 fiscal years and 8 quarters, taken from net income. */
function periodEnds(facts: Facts, currency: string): { annual: string[]; quarterly: string[] } {
  const rows = LINES.income_statement.net_income!.tags.flatMap((tag) => factsOf(facts, tag, currency));
  const years = rows.filter((row) => isYear(row) && ANNUAL_REPORTS.test(row.form)).map((row) => row.end);
  const quarters = rows.filter(isQuarter).map((row) => row.end);
  /** The latest `count` distinct period end dates, newest first. */
  const newest = (ends: string[], count: number) => [...new Set(ends)].sort().reverse().slice(0, count);
  return { annual: newest(years, 5), quarterly: newest([...quarters, ...years], 8) };
}

export type Statements = Record<"annual" | "quarterly", Record<Statement, StatementRecord[]>>;

/** The records of every statement, newest first; a line the company never filed is null. */
export function statementsFromFacts(facts: Facts): Statements {
  const currency = reportingCurrency(facts);
  const ends = periodEnds(facts, currency);
  /** One statement as a list of periods; periods with no value are left out. */
  const records = (statement: Statement, annual: boolean) =>
    ends[annual ? "annual" : "quarterly"].flatMap((end) => {
      const values = Object.fromEntries(
        Object.entries(LINES[statement]).map(([name, line]) => [name, lineValue(facts, line, currency, end, annual)]),
      );
      if (Object.values(values).every((value) => value === null)) return [];
      return [{ period_ending: end, reported_currency: currency, ...values }];
    });
  /** The three statements, for annual or quarterly periods. */
  const all = (annual: boolean) => ({
    income_statement: records("income_statement", annual),
    balance_sheet: records("balance_sheet", annual),
    cash_flow: records("cash_flow", annual),
  });
  return { annual: all(true), quarterly: all(false) };
}

/** The statements of a company; `null` when the SEC does not have this ticker or its figures. */
export async function secStatements(symbol: string, userAgent: string): Promise<Statements | null> {
  const company = await secCompany(symbol, userAgent);
  if (!company) return null;
  const cik = String(company.cik).padStart(10, "0");
  const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`;
  const answer = await secJson(url, companyFacts, userAgent);
  return answer && statementsFromFacts(answer.facts);
}
