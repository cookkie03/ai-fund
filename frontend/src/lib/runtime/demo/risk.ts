/** The invented risk limits and the rules that check every order. */
import type { ReadAnswer } from "../client.ts"
import { ago, DAY, HUMAN, round, type DemoReads } from "./base.ts"
import { CASH, equity, LEDGER } from "./portfolio.ts"

type Threshold = ReadAnswer<"risk_gate_rules">["rules"][number]["thresholds"][number]
type Limit = Threshold["key"]

/** Every limit with its value, the range it can take and how it is edited. */
const LIMITS: Record<Limit, Omit<Threshold, "key">> = {
  max_risk_per_trade_fraction: { value: 0.01, min: 0.001, max: 0.05, step: 0.001, unit: "fraction" },
  max_position_fraction: { value: 0.1, min: 0.01, max: 0.25, step: 0.001, unit: "fraction" },
  max_sector_fraction: { value: 0.3, min: 0.05, max: 0.6, step: 0.001, unit: "fraction" },
  max_open_positions: { value: 30, min: 1, max: 60, step: 1, unit: "count" },
  min_cash_reserve_fraction: { value: 0.05, min: 0, max: 0.5, step: 0.001, unit: "fraction" },
  min_risk_reward_ratio: { value: 1.5, min: 1, max: 4, step: 0.1, unit: "ratio" },
  earnings_embargo_days: { value: 0, min: 0, max: 10, step: 1, unit: "days" },
}

/** The lowest and highest value of a limit. */
const range = (key: Limit) => ({ min: LIMITS[key].min, max: LIMITS[key].max })

/** One rule of the risk gate, with the limit it checks, if any. */
const rule = (key: string, label: string, description: string, limit?: Limit, locked = false) => ({
  key: `rule.${key}.enabled`, label, description, enabled: true, locked,
  thresholds: limit ? [{ key: limit, ...LIMITS[limit] }] : [],
})

export const riskReads = {
  risk_gate_rules: () => ({
    version: 3,
    rules: [
      rule("no_short", "No short", "Blocks sells without an open position to cover."),
      rule("earnings_embargo", "Earnings embargo", "Blocks new entries within the embargo window before earnings.", "earnings_embargo_days"),
      rule("max_open_positions", "Max open positions", "Caps the number of concurrent open positions.", "max_open_positions"),
      rule("risk_per_trade", "Risk per trade", "Maximum loss accepted on a single trade.", "max_risk_per_trade_fraction"),
      rule("position_size", "Max position size", "Largest share of equity in one position.", "max_position_fraction"),
      rule("sector_exposure", "Max sector exposure", "Maximum exposure to a single sector.", "max_sector_fraction"),
      rule("cash_reserve", "Cash reserve", "Minimum cash reserve after an order executes.", "min_cash_reserve_fraction"),
      rule("risk_reward", "Risk / reward", "Minimum reward-to-risk ratio per trade.", "min_risk_reward_ratio"),
      rule("system_halt", "System halt", "Emergency stop: blocks all orders. Always on, cannot be switched off.", undefined, true),
    ],
  }),
  risk_limits: () => ({
    version: 3, updated_ts: ago(6 * DAY), updated_by: HUMAN,
    limits: {
      max_risk_per_trade_fraction: 0.01, max_position_fraction: 0.1, max_sector_fraction: 0.3, max_open_positions: 30,
      min_cash_reserve_fraction: 0.05, min_risk_reward_ratio: 1.5, earnings_embargo_days: 0,
      "rule.no_short.enabled": true, "rule.earnings_embargo.enabled": true, "rule.max_open_positions.enabled": true,
      "rule.risk_per_trade.enabled": true, "rule.position_size.enabled": true, "rule.sector_exposure.enabled": true,
      "rule.cash_reserve.enabled": true, "rule.risk_reward.enabled": true,
    },
    bounds: {
      max_risk_per_trade_fraction: range("max_risk_per_trade_fraction"),
      max_position_fraction: range("max_position_fraction"),
      max_sector_fraction: range("max_sector_fraction"),
      max_open_positions: range("max_open_positions"),
      min_cash_reserve_fraction: range("min_cash_reserve_fraction"),
      min_risk_reward_ratio: range("min_risk_reward_ratio"),
      earnings_embargo_days: range("earnings_embargo_days"),
    },
    usage: [
      { limit: "max_position_fraction", current: 0.084, threshold: 0.1, status: "near", detail: "NVDA at 8.4% of equity" },
      { limit: "max_sector_fraction", current: 0.41, threshold: 0.3, status: "breach", detail: "Technology is above the sector limit" },
      { limit: "min_cash_reserve_fraction", current: round(CASH / equity(), 4), threshold: 0.05, status: "ok", detail: "Cash after all open positions" },
      { limit: "max_open_positions", current: LEDGER.length, threshold: 30, status: "ok", detail: "Open positions" },
    ],
  }),
  risk_limits_history: () => [
    { version: 3, ts: ago(6 * DAY), actor: HUMAN, reason: "I reduce the max weight after October volatility", before: { max_position_fraction: 0.12 }, after: { max_position_fraction: 0.1 } },
    { version: 2, ts: ago(41 * DAY), actor: HUMAN, reason: "Stricter min R:R for breakouts", before: { min_risk_reward_ratio: 1.3 }, after: { min_risk_reward_ratio: 1.5 } },
  ],
} satisfies DemoReads
