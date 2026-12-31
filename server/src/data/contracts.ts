/** The project's own record for each kind of vendor data; a value the vendor does not give is null. */

/** One price bar, as a `prices_ohlcv` row: `ts` is UTC, `o h l c v` are open, high, low, close, volume. */
export type PriceBar = {
  symbol: string;
  ts: string;
  interval: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  source: string;
};

export type NewsArticle = {
  headline: string;
  summary: string | null;
  url: string;
  published_at: string;
  source: string;
  symbols: string[];
};

/** One statement as lists, newest period first, or the text saying why there is none. */
export type StatementTable = Record<string, (number | string | null)[]> | string;

export type StatementSet = {
  income_statement: StatementTable;
  balance_sheet: StatementTable;
  cash_flow: StatementTable;
};

export type Fundamentals = {
  source: string;
  data: { annual: StatementSet; quarterly: StatementSet } | { not_applicable: string } | Record<string, never>;
};

/** One period of one statement before it becomes a table: `period_ending` plus the lines. */
export type StatementRecord = { period_ending: string; [line: string]: number | string | null };

/** Ratios or analyst consensus: only the values the vendor gave. */
export type Figures = { source: string; data: Record<string, number | string> };

export type CompanyProfile = {
  symbol: string;
  name: string;
  sector: string;
  industry: string;
  /** Yahoo's type of the security: EQUITY, ETF, MUTUALFUND... */
  issue_type: string | null;
};

/** A `securities` row. */
export type Security = { symbol: string; name: string; sector: string; industry: string; source: string };

export type InsiderTrade = {
  symbol: string;
  transaction_date: string | null;
  source: string;
  filing_date: string | null;
  form: string | null;
  owner_name: string | null;
  owner_cik: string | null;
  owner_title: string | null;
  company_name: string | null;
  company_cik: string | null;
  director: boolean | null;
  officer: boolean | null;
  ten_percent_owner: boolean | null;
  other: boolean | null;
  other_text: string | null;
  security_type: string | null;
  transaction_type: string | null;
  transaction_timeliness: string | null;
  acquisition_or_disposition: string | null;
  securities_transacted: number | null;
  transaction_price: number | null;
  transaction_value: number | null;
  securities_owned: number | null;
  value_owned: number | null;
  ownership_type: string | null;
  nature_of_ownership: string | null;
  conversion_exercise_price: number | null;
  exercise_date: string | null;
  expiration_date: string | null;
  deemed_execution_date: string | null;
  underlying_security_title: string | null;
  underlying_security_shares: number | null;
  underlying_security_value: number | null;
  footnote: string | null;
  filing_url: string;
};

export type EarningsEvent = {
  kind: "earnings";
  ts: string;
  title: string;
  ticker: string;
  importance: "high";
  actual: number | null;
  forecast: number | null;
  reporting_time: string | null;
  source: string;
};

/** One event of the economic calendar, whoever the vendor is. */
export type EconomicEvent = {
  /** UTC, written `2027-01-13T13:30:00+00:00`: it is part of the stored event id. */
  ts: string;
  title: string;
  source: string;
  /** Full English name, for example "United States". */
  country: string | null;
  importance: "low" | "medium" | "high" | null;
  actual: number | null;
  forecast: number | null;
  previous: number | null;
};

/** A `macro_series` value; FX rates are series `FX_EURUSD` and so on. */
export type MacroPoint = { series_id: string; ts: string; value: number; source: string };

export type SectorPerformance = {
  sector: string;
  ts: string;
  perf: Record<"1d" | "1w" | "1m" | "3m", number | null>;
  source: string;
};
