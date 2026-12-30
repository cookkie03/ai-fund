/** The settings a user can change from the cockpit: the only description of them the cockpit receives. */
import { BAR_TIMEFRAMES } from "./defaults.ts";
import { AGENT_RUNTIMES, type OfficeSettings } from "./office-settings.ts";

export type SettingType = "int" | "float" | "enum" | "string" | "time" | "list" | "map";

export type SettingSpec = {
  type: SettingType;
  /** For numbers, and for the values of a "map". */
  min?: number;
  max?: number;
  options?: readonly string[];
  /** When a change takes effect: "live" now, "restart" at the next account restart. */
  apply: "live" | "restart";
  section: "market" | "agents" | "data" | "alerts";
  label: string;
  description: string;
  unit?: string;
  /** It can move money: saving it needs an explicit confirmation. */
  capital?: boolean;
  /** A text that may be left blank. */
  optional?: boolean;
};

type Extra = Omit<SettingSpec, "type" | "apply" | "section" | "label" | "description">;
type Section = SettingSpec["section"];

/** Makes a helper that describes settings of one type, such as "int" or "string". */
const spec = (type: SettingType) =>
  (section: Section, apply: SettingSpec["apply"], label: string, description: string, extra: Extra = {}): SettingSpec =>
    ({ type, section, apply, label, description, ...extra });

const int = spec("int");
const float = spec("float");
const choice = spec("enum");
const text = spec("string");
const time = spec("time");
/** A switch is stored as 1 or 0. */
const onOff = (section: Section, label: string, description: string) =>
  int(section, "live", label, description, { min: 0, max: 1 });
/** A setting that counts days, from 1 to `max`. */
const days = (label: string, description: string, max: number) =>
  int("data", "live", label, description, { min: 1, max });
/** Comma-separated vendor names, asked in order; a name that cannot serve the data is skipped. */
const vendor = (label: string, description: string) => text("data", "restart", label, description);
/** A decimal setting of the alerts section, with a range and a unit. */
const multiplier = (label: string, description: string, unit: string, min = 0.1, max = 10) =>
  float("alerts", "live", label, description, { min, max, unit });

// The key is a path inside OfficeSettings: "retention.daily_prices_days" is settings.retention.daily_prices_days.
// `limits.*` are not here: they are edited on the risk limits page.
const SHARED_SETTINGS: Record<string, SettingSpec> = {
  max_parallel: int("market", "live", "Maximum concurrency",
    "Maximum number of analysis cycles executed in parallel.", { min: 1, max: 32 }),
  approval_mode: choice("market", "restart", "Approval mode",
    "Automatic submission to the broker or manual approval request.", { options: ["auto", "manual"], capital: true }),
  db_size_alert_mb: int("data", "live", "DB size alert threshold (MB)",
    "Alert when the SQLite database exceeds this size.", { min: 10, max: 10000 }),
  scheduled_task_min_days: int("market", "live", "Minimum days for Scheduled tasks",
    "Shortest distance, in trading days, of a Scheduled task.", { min: 1, max: 365 }),
  scheduled_task_max_days: int("market", "live", "Maximum days for Scheduled tasks",
    "Longest distance, in trading days, of a Scheduled task.", { min: 1, max: 365 }),
  "market.bar_timeframe": choice("market", "restart", "Default timeframe",
    "Chart default timeframe. Note: changing the timeframe requires care with the k coefficients.",
    { options: Object.keys(BAR_TIMEFRAMES) }),
  "schedule.market_open": time("market", "restart", "Market open", "US session opening time (HH:MM)."),
  "schedule.market_close": time("market", "restart", "Market close", "US session closing time (HH:MM)."),
  "schedule.premarket_open": time("market", "restart", "Pre-market open", "Pre-market opening time (HH:MM)."),
  "schedule.timezone": text("market", "restart", "Timezone", "Reference timezone (e.g. America/New_York)."),
  starter_watchlist: spec("list")("market", "restart", "Starter watchlist",
    "Tickers a new account starts watching. Agents add and remove tickers afterwards."),
  "budgets.cycle_budget": int("agents", "live", "Cycle budget",
    "Budget for messages and subagent calls per cycle.", { min: 1, max: 1000 }),
  "budgets.market_analyst_activation_budget": int("agents", "live", "Market Analyst budget",
    "Budget per single Market Analyst activation.", { min: 1, max: 1000 }),
  "llm.reply_timeout_s": float("agents", "restart", "Reply timeout",
    "Longest wait for one model reply, retries included.", { min: 1, max: 3600, unit: "seconds" }),
  "llm.request_timeout_s": float("agents", "restart", "Request timeout",
    "Longest wait for one request to the model.", { min: 1, max: 3600, unit: "seconds" }),
  "llm.max_retries": int("agents", "restart", "Model retries",
    "How many times a failed request to the model is repeated.", { min: 0, max: 10 }),
  // For how many days each kind of data keeps its full detail: after that daily bars become weekly, weekly
  // bars monthly and hourly bars daily; news and LLM logs lose the long text and keep the summary.
  "retention.daily_prices_days": days("Daily bar retention", "Days of retention for daily bars.", 7300),
  "retention.weekly_prices_days": days("Weekly bar retention", "Days of retention for weekly bars.", 7300),
  "retention.hourly_bars_days": days("Hourly bar retention", "Days of retention for hourly bars.", 365),
  "retention.full_news_days": days("Full news retention", "Days of retention for full news text.", 365),
  "retention.llm_logs_days": days("LLM log retention", "Days of retention for LLM prompts and responses.", 365),
  "dossier_stale_days.default": days("Dossier freshness", "Days after which a dossier section counts as stale.", 3650),
  "data.vendor.prices": vendor("Price bar vendor", "Vendor of price history: yfinance."),
  "data.vendor.fundamentals": vendor("Fundamentals vendor", "Vendors of the financial statements: sec, yfinance."),
  "data.vendor.news": vendor("News vendor", "Vendors of news: alpaca, yfinance."),
  "data.vendor.macro_calendar": vendor("Macro calendar vendor",
    "Vendors of the economic calendar, merged into one: nasdaq, fred (needs a key), bea, federal_reserve."),
  "data.vendor.earnings_calendar": vendor("Earnings calendar vendor", "Vendor of the earnings calendar: nasdaq."),
  "data.vendor.macro_series": vendor("Macro series vendor",
    "Vendors of macroeconomic series: fred (needs a key), federal_reserve, oecd."),
  "data.vendor.fx": vendor("FX rate vendor", "Vendor of exchange rates: yfinance."),
  "data.vendor.insider": vendor("Insider vendor", "Vendor of insider trades: sec."),
  "data.vendor.ratios": vendor("Ratios vendor", "Vendor of financial ratios: yfinance."),
  "data.vendor.ratings": vendor("Ratings vendor", "Vendor of the analyst consensus: yfinance."),
  "data.vendor.securities": vendor("Securities vendor", "Vendor of company profiles: yfinance."),
  "data.vendor.sector_performance": vendor("Sector performance vendor", "Vendor of sector performance: yfinance."),
  "data.sec_user_agent": text("data", "restart", "SEC user agent",
    "Name and contact sent to SEC EDGAR with each request, as the SEC requires. Without it there are no financial " +
      "statements and no insider trades from the SEC.", { optional: true }),
  "news.interval_minutes": int("data", "live", "News ingestion interval",
    "Minutes between news ingestion runs. Default 15.", { min: 5, max: 240, unit: "minutes" }),
  "alerts.price.enabled": onOff("alerts", "Price alerts enabled",
    "Evaluates price alerts at every bar close on positions and watchlist."),
  "alerts.price.atr_k": multiplier("Price alert ATR multiplier (k)",
    "Movement >= k·ATR(14) from the previous close. Default 2.", "×ATR"),
  "alerts.price.volume_multiplier": multiplier("Volume multiplier (m)",
    "Volume >= m× average volume at the same time over N sessions. Default 2.", "×avg"),
  "alerts.price.volume_sessions": int("alerts", "live", "Volume sessions (N)",
    "Number of sessions used for the average volume over the same time band. Default 20.",
    { min: 1, max: 252, unit: "sessions" }),
  "alerts.price.level_distance_d": multiplier("Level distance (d)",
    "Price within d·ATR of stop loss, take profit or thesis level. Default 0.5.", "×ATR", 0, 5),
  "alerts.price.gap_g": multiplier("Opening gap (g)", "Opening gap >= g·ATR. Default 1.", "×ATR", 0),
  "alerts.price.cooldown_hours": int("alerts", "live", "Cooldown (hours)",
    "Minimum hours between two alerts on the same ticker. Default 3.", { min: 0, max: 168, unit: "hours" }),
  "alerts.earnings.enabled": onOff("alerts", "Earnings alerts enabled",
    "Creates an alert for each position with earnings within N trading days."),
  "alerts.earnings.window_days": int("alerts", "live", "Earnings window (trading days)",
    "Trading days within which the earnings alert triggers. Default 3.", { min: 1, max: 30, unit: "trading days" }),
  "alerts.calendar.enabled": onOff("alerts", "Macro calendar alerts enabled",
    "Creates an alert for each calendar event in line with the filters, scheduled before the event."),
  "alerts.calendar.countries": text("alerts", "live", "Countries",
    "Allowed countries, comma-separated. Default United States."),
  "alerts.calendar.importance_min": choice("alerts", "live", "Minimum importance",
    "Event importance threshold (when the vendor provides it). Default high.", { options: ["low", "medium", "high"] }),
  "alerts.calendar.keywords": text("alerts", "live", "Keyword allowlist",
    "Allowed keywords in the event name, comma-separated. Default CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE, " +
      "Unemployment, Retail Sales, PPI, ISM."),
  "alerts.calendar.lead_minutes": int("alerts", "live", "Lead time (minutes)",
    "Minutes before the event to schedule the alert. Default 30.", { min: 1, max: 1440, unit: "minutes" }),
  "alerts.market_shock.enabled": onOff("alerts", "Market shock alerts enabled",
    "Wakes the Market Analyst when a watched ticker moves sharply from the previous close."),
  "alerts.market_shock.thresholds": spec("map")("alerts", "live", "Market shock thresholds",
    "Ticker and the move, as a fraction (0.02 = 2%), up or down, that counts as a shock. SPY follows the US stock " +
      "market; TLT holds long US government bonds and falls when rates rise.",
    { min: 0.001, max: 1, unit: "fraction" }),
};

/** The settings that every agent has: runtime, model, endpoint, effort and daily budget. */
function agentSettings(agent: string): Record<string, SettingSpec> {
  return {
    [`agents.${agent}.runtime`]: choice("agents", "restart", "Runtime", "Program that runs this agent.",
      { options: AGENT_RUNTIMES }),
    [`agents.${agent}.model`]: text("agents", "restart", "Model",
      "Agent LLM model. 'default' uses the account's default endpoint."),
    [`agents.${agent}.endpoint`]: text("agents", "restart", "Endpoint",
      "Agent LLM endpoint. 'default' uses the account's default endpoint.", { optional: true }),
    [`agents.${agent}.effort`]: choice("agents", "live", "Effort", "Agent's reasoning level.",
      { options: ["low", "medium", "high"] }),
    // The cockpit speaks dollars; the settings store it as `daily_budget`.
    [`agents.${agent}.daily_budget_usd`]: float("agents", "live", "Daily budget (USD)",
      "Maximum daily budget in dollars for the agent's LLM calls; empty for none.",
      { min: 0, unit: "$", optional: true }),
  };
}

/** Every editable setting, one row per key, for the agents these settings know. */
export function settingsSchema(settings: OfficeSettings): Record<string, SettingSpec> {
  return Object.assign({}, SHARED_SETTINGS, ...Object.keys(settings.agents).map(agentSettings));
}
