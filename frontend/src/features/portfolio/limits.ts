/** The names, labels and formats of the risk limits, as the portfolio page shows them. */
import type { ReadAnswer } from "@/lib/runtime/client"

export type LimitName = keyof ReadAnswer<"risk_limits">["bounds"]

export const LIMIT_LABEL: Record<LimitName, string> = {
  max_risk_per_trade_fraction: "Risk per trade",
  max_position_fraction: "Position size",
  max_sector_fraction: "Sector exposure",
  max_open_positions: "Open positions",
  min_cash_reserve_fraction: "Cash reserve",
  min_risk_reward_ratio: "Minimum risk : reward",
  earnings_embargo_days: "Earnings embargo (days)",
}

/** The limits in the order the page lists them. */
export const LIMIT_NAMES: LimitName[] = [
  "max_risk_per_trade_fraction",
  "max_position_fraction",
  "max_sector_fraction",
  "max_open_positions",
  "min_cash_reserve_fraction",
  "min_risk_reward_ratio",
  "earnings_embargo_days",
]

/** True when the limit is a share of the fund (0.1 means 10%). */
export const isFraction = (name: string) => name.endsWith("_fraction")

/** A limit's value in words: a percentage, a number, or on/off for a rule switch. */
export function fmtLimit(name: string, value: unknown): string {
  if (value === undefined) return "—"
  if (typeof value === "boolean") return value ? "on" : "off"
  return isFraction(name) && typeof value === "number" ? `${(value * 100).toFixed(1)}%` : String(value)
}
