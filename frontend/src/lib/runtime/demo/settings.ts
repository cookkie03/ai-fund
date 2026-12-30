/** The invented settings, agent configurations, prompts and state of the program. */
import type { ReadAnswer } from "../client.ts"
import { ago, ahead, DAY, HOUR, HUMAN, type DemoReads, textOf } from "./base.ts"
import { CORE_AGENTS } from "./office.ts"
import { state } from "./state.ts"

type Item = ReadAnswer<"settings">["sections"][number]["items"][number]

/** One setting that was never changed. `more` adds its limits, choices, unit or other flags. */
function item(
  key: string, label: string, description: string, type: Item["type"], value: Item["value"], more: Partial<Item> = {},
): Item {
  return {
    key, label, description, type, value, running: value, default: value, min: null, max: null, options: null,
    unit: null, apply: "live", capital: false, overridden: false, ...more,
  }
}

/** The lowest and highest value of a setting, and its unit. */
const range = (min: number, max: number, unit: string | null = null) => ({ min, max, unit })
/** A switch is stored as 1 or 0. */
const SWITCH = range(0, 1)

const SECTIONS: ReadAnswer<"settings">["sections"] = [
  {
    id: "market",
    title: "Market and hours",
    items: [
      item("max_parallel", "Maximum concurrency", "Maximum number of analysis cycles executed in parallel.", "int", 3, { ...range(1, 32), overridden: true }),
      item("approval_mode", "Approval mode", "Automatic submission to the broker or manual approval request.", "enum", "manual", { options: ["auto", "manual"], apply: "restart", capital: true }),
      item("market.bar_timeframe", "Default timeframe", "Chart default timeframe.", "enum", "1h", { options: ["1m", "5m", "15m", "30m", "1h", "1d", "1w"], apply: "restart" }),
      item("schedule.market_open", "Market open", "US session opening time (HH:MM).", "time", "09:30", { apply: "restart" }),
      item("starter_watchlist", "Starter watchlist", "Tickers a new account starts watching.", "list", ["NVDA", "AMD", "MSFT"], { apply: "restart" }),
    ],
  },
  {
    id: "agents",
    title: "Agents",
    items: [
      item("budgets.cycle_budget", "Cycle budget", "Budget for messages and subagent calls per cycle.", "int", 40, range(1, 1000)),
      ...CORE_AGENTS.flatMap(({ name }) => [
        item(`agents.${name}.model`, "Model", "Agent LLM model. 'default' uses the account's default endpoint.", "string", "default", { apply: "restart", resolved: "demo-model" }),
        item(`agents.${name}.effort`, "Effort", "Agent's reasoning level.", "enum", name === "portfolio_manager" ? "high" : "medium", { options: ["low", "medium", "high"] }),
        item(`agents.${name}.daily_budget_usd`, "Daily budget (USD)", "Maximum daily budget for the agent's LLM calls; empty for none.", "float", 5, { min: 0, unit: "$" }),
      ]),
    ],
  },
  {
    id: "data",
    title: "Data and storage",
    items: [
      item("retention.daily_prices_days", "Daily bar retention", "Days of retention for daily bars.", "int", 1825, range(1, 7300)),
      item("news.interval_minutes", "News ingestion interval", "Minutes between news ingestion runs.", "int", 15, range(5, 240, "minutes")),
      item("data.vendor.news", "News vendor", "Vendors of news: alpaca, yfinance.", "string", "alpaca,yfinance", { apply: "restart" }),
    ],
  },
  {
    id: "alerts",
    title: "Alerts",
    items: [
      item("alerts.price.enabled", "Price alerts enabled", "Evaluates price alerts at every bar close.", "int", 1, SWITCH),
      item("alerts.price.atr_k", "Price alert ATR multiplier (k)", "Movement >= k·ATR(14) from the previous close.", "float", 2, range(0.1, 10, "×ATR")),
      item("alerts.price.volume_multiplier", "Volume multiplier (m)", "Volume >= m× average volume.", "float", 2, range(0.1, 10, "×avg")),
      item("alerts.price.volume_sessions", "Volume sessions (N)", "Sessions used for the average volume.", "int", 20, range(1, 252, "sessions")),
      item("alerts.price.level_distance_d", "Level distance (d)", "Price within d·ATR of stop, target or thesis level.", "float", 0.5, range(0, 5, "×ATR")),
      item("alerts.price.gap_g", "Opening gap (g)", "Opening gap >= g·ATR.", "float", 1, range(0, 10, "×ATR")),
      item("alerts.price.cooldown_hours", "Cooldown (hours)", "Minimum hours between two alerts on the same ticker.", "int", 3, range(0, 168, "hours")),
      item("alerts.earnings.enabled", "Earnings alerts enabled", "An alert for each position with earnings soon.", "int", 1, SWITCH),
      item("alerts.earnings.window_days", "Earnings window (trading days)", "Trading days within which the earnings alert triggers.", "int", 3, range(1, 30, "trading days")),
      item("alerts.calendar.enabled", "Macro calendar alerts enabled", "An alert for each calendar event that passes the filters.", "int", 1, SWITCH),
      item("alerts.calendar.countries", "Countries", "Allowed countries, comma-separated.", "string", "United States"),
      item("alerts.calendar.importance_min", "Minimum importance", "Event importance threshold.", "enum", "high", { options: ["low", "medium", "high"] }),
      item("alerts.calendar.keywords", "Keyword allowlist", "Allowed keywords in the event name.", "string", "CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE"),
      item("alerts.calendar.lead_minutes", "Lead time (minutes)", "Minutes before the event to schedule the alert.", "int", 30, range(1, 1440, "minutes")),
      item("alerts.market_shock.enabled", "Market shock alerts enabled", "Wakes the Market Analyst when a watched ticker moves sharply.", "int", 1, SWITCH),
      item("alerts.market_shock.thresholds", "Market shock thresholds", "Ticker and the move, as a fraction, that counts as a shock.", "map", { SPY: 0.02, TLT: 0.015 }, range(0.001, 1, "fraction")),
    ],
  },
]

const PROMPTS: Record<string, string> = {
  portfolio_manager:
    "You are the Portfolio Manager of a stock-only, USD-only portfolio.\n\nYou receive alerts, open one analysis cycle per ticker, ask the specialists for evidence and decide: accept, defer or ask for more.\n\nRisk and sizing come from deterministic tools. Never invent a number: read it from a tool. When the picture is enough, close the cycle with a decision and a next check date.",
  technical_analyst:
    "You are the Technical Analyst. Read price, volume and indicators from the deterministic tools only.\n\nDescribe trend, support and resistance, volatility and the setup you would trade. State what would invalidate it. You do not size or place orders.",
}

/** The version number of an agent's prompt: only the Portfolio Manager's was rewritten. */
const promptVersion = (agent: string) => (agent === "portfolio_manager" ? 3 : 1)

export const settingsReads = {
  settings: () => ({
    version: state.settingsVersion,
    updated_ts: ago(2 * DAY),
    updated_by: HUMAN,
    pending_restart: [],
    sections: SECTIONS.map((section) => ({
      ...section,
      items: section.items.map((i) => {
        const saved = state.settings[i.key] as Item["value"] | undefined
        return saved === undefined ? i : { ...i, value: saved, running: saved, overridden: true }
      }),
    })),
  }),
  agent_configs: () => CORE_AGENTS.map((a) => ({
    agent: a.name, role: a.role, model: "default", endpoint: "default", resolved_model: "demo-model",
    resolved_endpoint: "demo://local", effort: a.name === "portfolio_manager" ? "high" : "medium",
    daily_budget_usd: 5, today_cost: a.cost, prompt_version: promptVersion(a.name), prompt_updated_ts: ago(2 * DAY),
  })),
  prompt: (q) => {
    const agent = textOf(q.agent, "portfolio_manager")
    return {
      agent, version: promptVersion(agent), text: PROMPTS[agent] ?? PROMPTS.portfolio_manager,
      updated_ts: ago(2 * DAY), updated_by: HUMAN, reason: "Demo dataset", is_default: false,
    }
  },
  prompt_history: () => [
    { version: 3, ts: ago(2 * DAY), actor: HUMAN, reason: "Clarifies the boundary with the Risk Gate", chars: 412 },
    { version: 2, ts: ago(11 * DAY), actor: HUMAN, reason: "Adds the cycle budget", chars: 388 },
    { version: 1, ts: ago(30 * DAY), actor: HUMAN, reason: "First draft", chars: 331 },
  ],
  runtime_health: () => ({
    version: "0.0.0-demo", commit: null, started_ts: ago(3 * HOUR), uptime_s: 10_800,
    db: { path_label: "demo (in memory)", size_bytes: 0, wal_bytes: 0, alert_mb: 500, last_backup_ts: ago(DAY) },
    jobs: [
      { name: "data_refresh", last_run_ts: ago(6 * HOUR), last_status: "ok", last_error: null, next_run_ts: ahead(18 * HOUR) },
      { name: "retention", last_run_ts: ago(DAY), last_status: "ok", last_error: null, next_run_ts: ahead(6 * HOUR) },
    ],
    errors: [], sse_clients: null,
    broker: { ok: false, detail: "Demo: no broker is connected." },
    llm: { ok: null, detail: "Demo: no model endpoint is called." },
  }),
  backups: () => [1, 2, 3].map((days) => ({
    name: `office-${ago(days * DAY).slice(0, 10)}.db`, ts: ago(days * DAY), size_bytes: 4_864_000 - days * 52_000,
  })),
  extractors: () => [
    { kind: "prices_ohlcv", vendor: "yfinance", last_fetch: ago(6 * HOUR), next_due: ahead(18 * HOUR), rows: 48_200, paused_until: null, last_error: null, tickers: 14, missing: [] },
    { kind: "news", vendor: "yfinance", last_fetch: ago(HOUR / 4), next_due: ahead(HOUR / 4), rows: 1_240, paused_until: null, last_error: null, tickers: 14, missing: [] },
  ],
} satisfies DemoReads
