import assert from "node:assert/strict";
import { test } from "node:test";
import { BAR_TIMEFRAMES } from "../../src/config/defaults.ts";
import {
  checkConfig, getAgent, officeSettingsSchema, resolveAgentLlm, resolveLlm,
} from "../../src/config/office-settings.ts";

/** Reads the settings from test input. */
const parse = (input: unknown = {}) => officeSettingsSchema.parse(input);
const VALID_ENV = { LLM_BASE_URL: "https://openrouter.ai/api/v1", LLM_API_KEY: "sk-test" };

test("the factory defaults", () => {
  const settings = parse();
  assert.equal(settings.max_parallel, 3);
  assert.equal(settings.approval_mode, "auto");
  assert.equal(settings.db_size_alert_mb, 500);
  assert.deepEqual([settings.scheduled_task_min_days, settings.scheduled_task_max_days], [1, 60]);
  assert.deepEqual(settings.schedule, {
    market_open: "09:30", market_close: "16:00", premarket_open: "09:00", timezone: "America/New_York",
  });
  assert.deepEqual(settings.budgets, { cycle_budget: 50, market_analyst_activation_budget: 15 });
  assert.deepEqual(settings.limits, {
    max_risk_per_trade_fraction: 0.01, max_position_fraction: 0.1, max_sector_fraction: 0.3,
    max_open_positions: 30, min_cash_reserve_fraction: 0.05, min_risk_reward_ratio: 1.5, earnings_embargo_days: 0,
  });
  assert.deepEqual(settings.retention, {
    daily_prices_days: 1825, weekly_prices_days: 3650, hourly_bars_days: 90, full_news_days: 90, llm_logs_days: 180,
  });
  assert.equal(settings.market.bar_timeframe, "1h");
  assert.deepEqual(settings.dossier_stale_days, { default: 30 });
  assert.equal(settings.news.interval_minutes, 15);
  const efforts = Object.entries(settings.agents).map(([name, agent]) => [name, agent.effort]);
  assert.deepEqual(Object.fromEntries(efforts), {
    portfolio_manager: "high", bridge: "high", ticker_agent: "medium", market_analyst: "medium",
    sentiment_analyst: "medium", technical_analyst: "medium", fundamental_analyst: "medium",
    risk_analyst: "medium", subagent: "low",
  });
  assert.equal(getAgent(settings, "bridge").daily_budget, 10);
  assert.ok(Object.values(settings.agents).every((a) => a.runtime === "pi" && a.model === "default" && a.endpoint === ""));
});

test("settings saved before the new keys load with their defaults", () => {
  const settings = parse({ agent_harness: "pi", alerts: { price: { atr_k: 3 } }, data: { vendor: { fx: "x" } } });
  assert.equal("agent_harness" in settings, false);
  assert.equal(settings.alerts.price.atr_k, 3);
  assert.deepEqual(settings.alerts.market_shock, { enabled: true, thresholds: { SPY: 0.02, TLT: 0.015 } });
  assert.equal(settings.data.sec_user_agent, "");
  assert.equal(settings.data.vendor.fx, "x");
  assert.deepEqual(settings.llm, { reply_timeout_s: 300, request_timeout_s: 60, max_retries: 2 });
  assert.deepEqual(settings.starter_watchlist, ["NVDA", "MSFT", "AAPL", "GOOGL", "AMZN", "META", "AVGO", "TSLA", "BRK.B", "JPM"]);
});

test("form values are read, wrong ones are refused", () => {
  assert.equal(parse({ max_parallel: "4" }).max_parallel, 4);
  assert.equal(parse({ alerts: { price: { enabled: 0 } } }).alerts.price.enabled, false);
  assert.equal(parse({ limits: { max_position_fraction: "0.2" } }).limits.max_position_fraction, 0.2);
  for (const timeframe of Object.keys(BAR_TIMEFRAMES)) {
    assert.equal(parse({ market: { bar_timeframe: timeframe } }).market.bar_timeframe, timeframe);
  }
  const wrong = [
    { market: { bar_timeframe: "2h" } }, { max_parallel: 2.5 }, { max_parallel: "" }, { max_parallel: null },
    { approval_mode: "yolo" }, { news: { interval_minutes: 4 } }, { news: { interval_minutes: 241 } },
    { agents: { x: { runtime: "other" } } }, { agents: { x: { effort: "max" } } },
    { alerts: { price: { enabled: "maybe" } } }, { schedule: { market_open: 930 } },
  ];
  for (const input of wrong) assert.throws(() => parse(input), JSON.stringify(input));
});

test("an agent is found by name or alias", () => {
  const settings = parse();
  const aliases = {
    pm: "portfolio_manager", Portfolio: "portfolio_manager", market: "market_analyst", sentiment: "sentiment_analyst",
    technical: "technical_analyst", fundamental: "fundamental_analyst", risk: "risk_analyst",
    "Risk Analyst": "risk_analyst", "ticker:AAPL": "ticker_agent", subagent: "subagent",
  };
  for (const [alias, name] of Object.entries(aliases)) assert.equal(getAgent(settings, alias), settings.agents[name], alias);
  assert.throws(() => getAgent(settings, "nobody"), /Unknown agent: 'nobody'/);
  assert.throws(() => getAgent(settings, "constructor"), /Unknown agent/);
  assert.equal(getAgent(parse({ agents: { new_agent: { model: "m" } } }), "new_agent").effort, "high");
});

test("default or empty follows the account, explicit values are kept", () => {
  const settings = parse();
  const env = { LLM_BASE_URL: "https://a.example/v1", LLM_MODEL: "model-a" };
  assert.deepEqual(resolveAgentLlm(settings, "market", env), ["model-a", "https://a.example/v1"]);
  const agent = getAgent(settings, "market");
  const cases: [object, string[]][] = [
    [{ model: "Default" }, ["model-a", "https://a.example/v1"]],
    [{ model: "", endpoint: "DEFAULT" }, ["model-a", "https://a.example/v1"]],
    [{ model: "mine" }, ["mine", "https://a.example/v1"]],
    [{ endpoint: "https://own.example/v1" }, ["model-a", "https://own.example/v1"]],
  ];
  for (const [change, expected] of cases) assert.deepEqual(resolveLlm({ ...agent, ...change }, env), expected);
  assert.deepEqual(resolveLlm(agent, {}), ["default", ""]);
});

test("checkConfig reports missing keys, endpoints and values out of range", () => {
  const settings = parse();
  assert.deepEqual(checkConfig(settings, VALID_ENV), []);
  assert.match(checkConfig(settings, { LLM_BASE_URL: VALID_ENV.LLM_BASE_URL }).join("\n"), /Missing environment variable 'LLM_API_KEY'/);
  assert.match(checkConfig(settings, { LLM_API_KEY: "k" }).join("\n"), /No LLM endpoint resolvable/);

  const bad = parse({
    agents: { x: { model: " " } },
    limits: {
      max_risk_per_trade_fraction: 1.5, max_position_fraction: -0.1, max_sector_fraction: 0, max_open_positions: 0,
      min_cash_reserve_fraction: 1, min_risk_reward_ratio: -1, earnings_embargo_days: -1,
    },
    budgets: { cycle_budget: 0, market_analyst_activation_budget: -5 },
    retention: { llm_logs_days: 0 },
    max_parallel: 0, db_size_alert_mb: -10, scheduled_task_min_days: 0, scheduled_task_max_days: -1,
  });
  const problems = checkConfig(bad, VALID_ENV);
  const expected = [
    "Model cannot be empty", "max_risk_per_trade_fraction", "max_position_fraction", "max_sector_fraction",
    "max_open_positions", "min_cash_reserve_fraction", "min_risk_reward_ratio", "earnings_embargo_days",
    "budgets.cycle_budget", "market_analyst_activation_budget", "max_parallel", "db_size_alert_mb",
    "scheduled_task_min_days must", "scheduled_task_max_days must", "retention days",
  ];
  assert.equal(problems.length, expected.length);
  for (const part of expected) assert.ok(problems.some((problem) => problem.includes(part)), part);
});
