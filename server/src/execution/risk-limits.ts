/** Risk Gate limits versioned in the DB: every change keeps who made it, why, and the values before and after. */
import { dec } from "../decimal.ts";
import type { OfficeSettings } from "../config/office-settings.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import {
  addInbox, insertRiskLimitsVersion, latestRiskLimitsVersion, listRiskLimitsVersions,
} from "../storage/office/versions.ts";
import { type GateLimits, RULE_KEYS, type RuleKey } from "./risk-gate.ts";

export type LimitName = keyof OfficeSettings["limits"];
/** The thresholds under their API names, plus one boolean per `rule.<name>.enabled` key. */
export type RiskLimits = Record<LimitName, number> & Record<RuleKey, boolean>;
export type ActiveLimits = {
  version: number;
  updated_ts: string | null;
  updated_by: string | null;
  limits: RiskLimits;
};

/** The range a change from the cockpit may use (both ends included), with the step and unit of its input. */
export const THRESHOLDS: Record<LimitName, { min: number; max: number; integer: boolean; step: number; unit: string }> = {
  max_risk_per_trade_fraction: { min: 0.001, max: 0.05, integer: false, step: 0.001, unit: "fraction" },
  max_position_fraction: { min: 0.01, max: 0.25, integer: false, step: 0.001, unit: "fraction" },
  max_sector_fraction: { min: 0.05, max: 0.6, integer: false, step: 0.001, unit: "fraction" },
  max_open_positions: { min: 1, max: 100, integer: true, step: 1, unit: "count" },
  min_cash_reserve_fraction: { min: 0, max: 0.5, integer: false, step: 0.001, unit: "fraction" },
  min_risk_reward_ratio: { min: 1, max: 10, integer: false, step: 0.1, unit: "ratio" },
  earnings_embargo_days: { min: 0, max: 10, integer: true, step: 1, unit: "days" },
};
const LIMIT_NAMES = Object.keys(THRESHOLDS) as LimitName[];

type RuleDescription = { label: string; description: string; thresholds: LimitName[]; locked: boolean };
/** The description of one risk rule for the cockpit. */
const rule = (label: string, description: string, ...thresholds: LimitName[]): RuleDescription =>
  ({ label, description, thresholds, locked: false });

/** How the cockpit shows each rule; `locked` rules cannot be switched off. */
export const RULE_METADATA: Record<RuleKey | "rule.system_halt.enabled", RuleDescription> = {
  "rule.no_short.enabled": rule(
    "No short", "Blocks short sales: a sell needs an open position with enough shares."),
  "rule.earnings_embargo.enabled": rule(
    "Earnings embargo", "Blocks new buys in the trading days before an earnings release. 0 days turns it off.",
    "earnings_embargo_days"),
  "rule.max_open_positions.enabled": rule(
    "Max open positions", "Caps how many positions can be open at the same time.", "max_open_positions"),
  "rule.risk_per_trade.enabled": rule(
    "Risk per trade", "Maximum loss accepted on a single trade, as a share of equity.",
    "max_risk_per_trade_fraction"),
  "rule.position_size.enabled": rule(
    "Max position size", "Maximum weight of a single position, as a share of equity.", "max_position_fraction"),
  "rule.sector_exposure.enabled": rule(
    "Max sector exposure", "Maximum exposure to a single sector, as a share of equity.", "max_sector_fraction"),
  "rule.cash_reserve.enabled": rule(
    "Cash reserve", "Minimum cash left after the order, as a share of equity.", "min_cash_reserve_fraction"),
  "rule.risk_reward.enabled": rule(
    "Risk / reward", "Minimum ratio between potential gain and risk on a trade.", "min_risk_reward_ratio"),
  "rule.system_halt.enabled": {
    label: "System halt",
    description: "Emergency stop: blocks every order while active. Always on, cannot be disabled.",
    thresholds: [],
    locked: true,
  },
};

/** Values outside bounds or unknown fields; `reasons` lists every violation. */
export class LimitsValidationError extends Error {
  reasons: string[];

  constructor(reasons: string[]) {
    super(reasons.join("; "));
    this.name = "LimitsValidationError";
    this.reasons = reasons;
  }
}

/** Version 0: the thresholds of the office settings, with every rule switched on. */
export function defaultLimits(settings: OfficeSettings["limits"]): RiskLimits {
  const rules = Object.fromEntries(RULE_KEYS.map((key) => [key, true])) as Record<RuleKey, boolean>;
  return { ...settings, ...rules };
}

/** The limits in force: the last version on top of the defaults. */
export function activeLimits(db: OfficeDb, settings: OfficeSettings["limits"]): ActiveLimits {
  const row = latestRiskLimitsVersion(db);
  const defaults = defaultLimits(settings);
  if (!row) return { version: 0, updated_ts: null, updated_by: null, limits: defaults };
  const limits = { ...defaults, ...JSON.parse(row.after_json) };
  return { version: row.version, updated_ts: row.ts, updated_by: row.actor, limits };
}

/** The stored limits as the Risk Gate reads them; a value that is not a number throws. */
export function gateLimitsFrom(limits: RiskLimits): GateLimits {
  /** The value as a whole number. */
  const count = (value: number) => Math.trunc(dec(value).toNumber());
  return {
    maxRiskPerTrade: dec(limits.max_risk_per_trade_fraction),
    maxPositionSize: dec(limits.max_position_fraction),
    maxSectorExposure: dec(limits.max_sector_fraction),
    maxOpenPositions: count(limits.max_open_positions),
    minCashReserve: dec(limits.min_cash_reserve_fraction),
    minRiskReward: dec(limits.min_risk_reward_ratio),
    earningsBlackoutTradingDays: count(limits.earnings_embargo_days),
    enabled: Object.fromEntries(RULE_KEYS.map((key) => [key, Boolean(limits[key] ?? true)])),
  };
}

/** Limits to pass to the Risk Gate, read at every evaluation and never copied at startup. */
export function activeGateLimits(db: OfficeDb, settings: OfficeSettings["limits"]): GateLimits {
  return gateLimitsFrom(activeLimits(db, settings).limits);
}

/** Checks a partial change of thresholds or switches; throws `LimitsValidationError` listing every problem. */
export function validateLimits(partial: Record<string, unknown>): Partial<RiskLimits> {
  if (Object.keys(partial).length === 0) throw new LimitsValidationError(["No limits to change"]);
  const reasons: string[] = [];
  const clean: Record<string, number | boolean> = {};
  for (const [name, raw] of Object.entries(partial)) {
    if ((RULE_KEYS as readonly string[]).includes(name)) {
      if (typeof raw === "boolean") clean[name] = raw;
      else reasons.push(`${name}: must be true/false (${JSON.stringify(raw)})`);
      continue;
    }
    if (!(LIMIT_NAMES as string[]).includes(name)) {
      reasons.push(`Unknown limit: ${name}`);
      continue;
    }
    const { min, max, integer } = THRESHOLDS[name as LimitName];
    if (typeof raw !== "number" || !Number.isFinite(raw)) reasons.push(`${name}: non-numeric value (${String(raw)})`);
    else if (integer && !Number.isInteger(raw)) reasons.push(`${name}: must be an integer (${raw})`);
    else if (raw < min || raw > max) reasons.push(`${name}: ${raw} outside bounds [${min}, ${max}]`);
    else clean[name] = raw;
  }
  if (reasons.length) throw new LimitsValidationError(reasons);
  return clean as Partial<RiskLimits>;
}

/** Saves a change as a new version, with an Inbox entry and the `risk_limits.updated` event. */
export function updateRiskLimits(
  db: OfficeDb,
  settings: OfficeSettings["limits"],
  partial: Record<string, unknown>,
  reason: string,
  actor: string,
): ActiveLimits {
  const clean = validateLimits(partial);
  if (!reason.trim()) throw new LimitsValidationError(["Reason is mandatory"]);
  return db.transaction(() => {
    const before = activeLimits(db, settings).limits;
    const keys = (Object.keys(clean) as (keyof RiskLimits)[]).filter((key) => before[key] !== clean[key]);
    if (!keys.length) throw new LimitsValidationError(["No difference from active limits"]);
    const old = Object.fromEntries(keys.map((key) => [key, before[key]]));
    const changed = Object.fromEntries(keys.map((key) => [key, clean[key]]));
    const version = insertRiskLimitsVersion(db, {
      actor, reason: reason.trim(), before: old, after: { ...before, ...clean },
    });
    const summary = keys.map((key) => `${key} ${before[key]} → ${clean[key]}`).join(", ");
    addInbox(db, { kind: "risk_limits_updated", text: `Risk limits v${version} (${actor}): ${summary}. ${reason}` });
    const active = activeLimits(db, settings);
    db.eventLog?.append({
      type: "risk_limits.updated",
      subject: `risk_limits:${version}`,
      payload: {
        version, updated_by: actor, reason: reason.trim(), before: old, after: changed, limits: active.limits,
      },
      actor,
    });
    return active;
  });
}

/** The changes of the limits, newest first; `before` and `after` hold the changed keys only. */
export function riskLimitsHistory(db: OfficeDb, limit = 50) {
  return listRiskLimitsVersions(db, limit).map((row) => {
    const before: Record<string, unknown> = JSON.parse(row.before_json);
    const after: Record<string, unknown> = JSON.parse(row.after_json);
    return {
      version: row.version,
      ts: row.ts,
      actor: row.actor,
      reason: row.reason,
      before,
      after: Object.fromEntries(Object.entries(after).filter(([key]) => key in before)),
    };
  });
}
