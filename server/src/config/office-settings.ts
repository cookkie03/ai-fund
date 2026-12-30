/** The office settings: their shape, limits and factory defaults, and how an agent's model is resolved. */
import { z } from "zod";
import { BAR_TIMEFRAMES, DEFAULT_DATA_VENDORS, type BarTimeframe } from "./defaults.ts";
import type { Env } from "./env.ts";

/** The programs that can run an agent (ADR 0010). */
export const AGENT_RUNTIMES = ["pi"] as const;

// Saved settings and forms may carry "3" for 3 or 1 for true: these are read, anything else is refused.
const numberLike = (value: unknown): unknown => {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value))) return Number(value);
  return value;
};
/** Turns words like "yes" or "0" into true or false; anything else is left as it is. */
const booleanLike = (value: unknown): unknown => {
  if (typeof value !== "number" && typeof value !== "string") return value;
  const word = String(value).toLowerCase();
  if (["1", "true", "t", "yes", "y", "on"].includes(word)) return true;
  if (["0", "false", "f", "no", "n", "off"].includes(word)) return false;
  return value;
};

const wholeNumber = z.preprocess(numberLike, z.number().int());
const decimalNumber = z.preprocess(numberLike, z.number());
/** A whole number setting with a default. */
const int = (value: number) => wholeNumber.default(value);
/** A decimal number setting with a default. */
const float = (value: number) => decimalNumber.default(value);
/** A yes/no setting with a default. */
const bool = (value: boolean) => z.preprocess(booleanLike, z.boolean()).default(value);
/** A text setting with a default. */
const text = (value: string) => z.string().default(value);

const agentConfigSchema = z.object({
  runtime: z.enum(AGENT_RUNTIMES).default("pi"),
  endpoint: text(""),
  model: text("default"),
  effort: z.enum(["low", "medium", "high"]).default("high"),
  daily_budget: z.preprocess(numberLike, z.number().nullable()).default(null),
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

const DEFAULT_AGENTS = {
  portfolio_manager: { effort: "high" },
  bridge: { effort: "high", daily_budget: 10 },
  ticker_agent: { effort: "medium" },
  market_analyst: { effort: "medium" },
  sentiment_analyst: { effort: "medium" },
  technical_analyst: { effort: "medium" },
  fundamental_analyst: { effort: "medium" },
  risk_analyst: { effort: "medium" },
  subagent: { effort: "low" },
} as const;

/** Starting values of the Risk Gate limits; values saved from the cockpit win over these. */
const limitsSchema = z.object({
  max_risk_per_trade_fraction: float(0.01),
  max_position_fraction: float(0.1),
  max_sector_fraction: float(0.3),
  max_open_positions: int(30),
  min_cash_reserve_fraction: float(0.05),
  min_risk_reward_ratio: float(1.5),
  earnings_embargo_days: int(0), // no new entry within N trading days of earnings; 0 = off
});

const scheduleSchema = z.object({
  market_open: text("09:30"),
  market_close: text("16:00"),
  premarket_open: text("09:00"),
  timezone: text("America/New_York"),
});
export type ScheduleHours = z.infer<typeof scheduleSchema>;

const vendorSchema = z.object({
  prices: text(DEFAULT_DATA_VENDORS.prices),
  fundamentals: text(DEFAULT_DATA_VENDORS.fundamentals),
  news: text(DEFAULT_DATA_VENDORS.news),
  macro_calendar: text(DEFAULT_DATA_VENDORS.macro_calendar),
  earnings_calendar: text(DEFAULT_DATA_VENDORS.earnings_calendar),
  macro_series: text(DEFAULT_DATA_VENDORS.macro_series),
  fx: text(DEFAULT_DATA_VENDORS.fx),
  insider: text(DEFAULT_DATA_VENDORS.insider),
  ratios: text(DEFAULT_DATA_VENDORS.ratios),
  ratings: text(DEFAULT_DATA_VENDORS.ratings),
  securities: text(DEFAULT_DATA_VENDORS.securities),
  sector_performance: text(DEFAULT_DATA_VENDORS.sector_performance),
});

const alertsSchema = z.object({
  price: z
    .object({
      enabled: bool(true),
      atr_k: float(2), // movement >= k x ATR(14) since previous close
      volume_multiplier: float(2),
      volume_sessions: int(20),
      level_distance_d: float(0.5), // price within d x ATR of stop, take profit or thesis level
      gap_g: float(1), // opening gap >= g x ATR
      cooldown_hours: int(3),
    })
    .prefault({}),
  earnings: z.object({ enabled: bool(true), window_days: int(3) }).prefault({}),
  calendar: z
    .object({
      enabled: bool(true),
      countries: text("United States"),
      importance_min: text("high"),
      keywords: text("CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE, Unemployment, Retail Sales, PPI, ISM"),
      lead_minutes: int(30),
    })
    .prefault({}),
  // The move from the previous close, up or down, that wakes the Market Analyst.
  // SPY follows the US stock market; TLT holds long US government bonds and falls when rates rise.
  market_shock: z
    .object({
      enabled: bool(true),
      thresholds: z
        .record(z.string(), z.preprocess(numberLike, z.number().positive()))
        .prefault({ SPY: 0.02, TLT: 0.015 }),
    })
    .prefault({}),
});

/** Every office setting. `parse({})` gives the factory defaults; unknown stored keys are ignored. */
export const officeSettingsSchema = z.object({
  agents: z.record(z.string(), agentConfigSchema).prefault(DEFAULT_AGENTS),
  limits: limitsSchema.prefault({}),
  schedule: scheduleSchema.prefault({}),
  budgets: z.object({ cycle_budget: int(50), market_analyst_activation_budget: int(15) }).prefault({}),
  retention: z
    .object({
      daily_prices_days: int(1825), // then downsampled to weekly
      weekly_prices_days: int(3650), // then downsampled to monthly
      hourly_bars_days: int(90), // then downsampled to daily
      full_news_days: int(90), // then headline and summary only
      llm_logs_days: int(180), // then metadata only
    })
    .prefault({}),
  market: z
    .object({
      bar_timeframe: z.enum(Object.keys(BAR_TIMEFRAMES) as [BarTimeframe, ...BarTimeframe[]]).default("1h"),
    })
    .prefault({}),
  data: z.object({ vendor: vendorSchema.prefault({}), sec_user_agent: text("") }).prefault({}),
  llm: z
    .object({
      reply_timeout_s: z.preprocess(numberLike, z.number().positive()).default(300), // one reply, retries included
      request_timeout_s: z.preprocess(numberLike, z.number().positive()).default(60),
      max_retries: z.preprocess(numberLike, z.number().int().min(0)).default(2),
    })
    .prefault({}),
  starter_watchlist: z
    .array(z.string())
    .default(() => ["NVDA", "MSFT", "AAPL", "GOOGL", "AMZN", "META", "AVGO", "TSLA", "BRK.B", "JPM"]),
  dossier_stale_days: z.record(z.string(), wholeNumber).prefault({ default: 30 }),
  max_parallel: int(3),
  db_size_alert_mb: int(500),
  approval_mode: z.enum(["auto", "manual"]).default("auto"),
  scheduled_task_min_days: int(1),
  scheduled_task_max_days: int(60),
  alerts: alertsSchema.prefault({}),
  news: z.object({ interval_minutes: z.preprocess(numberLike, z.number().int().min(5).max(240)).default(15) }).prefault({}),
});
export type OfficeSettings = z.infer<typeof officeSettingsSchema>;

const AGENT_ALIASES: Record<string, string> = {
  pm: "portfolio_manager",
  portfolio: "portfolio_manager",
  market: "market_analyst",
  sentiment: "sentiment_analyst",
  technical: "technical_analyst",
  fundamental: "fundamental_analyst",
  risk: "risk_analyst",
};

/** The configuration of an agent, by its name or a common alias; an unknown name is an error. */
export function getAgent(settings: OfficeSettings, name: string): AgentConfig {
  const key = name.toLowerCase().trim().replaceAll(" ", "_").replaceAll("-", "_");
  let canonical = key.startsWith("ticker:") ? "ticker_agent" : key;
  if (Object.hasOwn(AGENT_ALIASES, canonical)) canonical = AGENT_ALIASES[canonical]!;
  const config = Object.hasOwn(settings.agents, canonical) ? settings.agents[canonical] : undefined;
  if (!config) throw new Error(`Unknown agent: '${name}'`);
  return config;
}

/** True when the value means "use the default": empty or "default". */
const isDefault = (value: string) => value === "" || value.toLowerCase() === "default";

/**
 * The model and endpoint an agent really uses: "default" or empty means the account's default
 * endpoint (`LLM_MODEL`, `LLM_BASE_URL`); anything else is kept.
 */
export function resolveLlm(config: AgentConfig, env: Env = process.env): [model: string, endpoint: string] {
  const model = isDefault(config.model) ? (env.LLM_MODEL ?? "").trim() || config.model : config.model;
  const endpoint = isDefault(config.endpoint) ? (env.LLM_BASE_URL ?? "").trim() || config.endpoint : config.endpoint;
  return [model, endpoint];
}

/** The model and endpoint of a configured agent, by name. */
export function resolveAgentLlm(settings: OfficeSettings, agentName: string, env: Env = process.env) {
  return resolveLlm(getAgent(settings, agentName), env);
}

/** Missing keys and invalid values, as sentences for the `config check` command. */
export function checkConfig(settings: OfficeSettings, env: Env = process.env): string[] {
  const problems: string[] = [];
  /** Adds the problem to the list when the condition is false. */
  const need = (ok: boolean, problem: string) => {
    if (!ok) problems.push(problem);
  };

  const baseUrl = (env.LLM_BASE_URL ?? "").trim();
  for (const [name, agent] of Object.entries(settings.agents)) {
    need(Boolean(env.LLM_API_KEY?.trim()), `Missing environment variable 'LLM_API_KEY' for agent '${name}'`);
    const own = agent.endpoint.trim();
    const endpoint = isDefault(own) ? baseUrl : own;
    need(
      endpoint.startsWith("http://") || endpoint.startsWith("https://"),
      `No LLM endpoint resolvable for agent '${name}' (set LLM_BASE_URL or an endpoint for the agent)`,
    );
    need(Boolean(agent.model.trim()), `Model cannot be empty for agent '${name}'`);
  }

  const limits = settings.limits;
  /** True for a number above 0 and at most 1. */
  const fraction = (value: number) => value > 0 && value <= 1;
  need(fraction(limits.max_risk_per_trade_fraction), "limits.max_risk_per_trade_fraction must be in (0, 1]");
  need(fraction(limits.max_position_fraction), "limits.max_position_fraction must be in (0, 1]");
  need(fraction(limits.max_sector_fraction), "limits.max_sector_fraction must be in (0, 1]");
  need(limits.max_open_positions >= 1, "limits.max_open_positions must be >= 1");
  need(
    limits.min_cash_reserve_fraction >= 0 && limits.min_cash_reserve_fraction < 1,
    "limits.min_cash_reserve_fraction must be in [0, 1)",
  );
  need(limits.min_risk_reward_ratio > 0, "limits.min_risk_reward_ratio must be > 0");
  need(limits.earnings_embargo_days >= 0, "limits.earnings_embargo_days must be >= 0");

  need(settings.budgets.cycle_budget >= 1, "budgets.cycle_budget must be >= 1");
  need(
    settings.budgets.market_analyst_activation_budget >= 1,
    "budgets.market_analyst_activation_budget must be >= 1",
  );
  need(settings.max_parallel >= 1, "max_parallel must be >= 1");
  need(settings.db_size_alert_mb > 0, "db_size_alert_mb must be > 0");
  need(settings.scheduled_task_min_days >= 1, "scheduled_task_min_days must be >= 1");
  need(
    settings.scheduled_task_max_days >= settings.scheduled_task_min_days,
    "scheduled_task_max_days must be >= scheduled_task_min_days",
  );
  need(Object.values(settings.retention).every((days) => days >= 1), "retention days must be >= 1");
  return problems;
}
