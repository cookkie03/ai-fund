/** Portfolio, allocation, performance and risk limits as the cockpit reads them. */
import {
  activeLimits, type LimitName, type RiskLimits, RULE_METADATA, riskLimitsHistory as limitsHistory, THRESHOLDS,
} from "../../execution/risk-limits.ts";
import type { Position } from "../../brokers/types.ts";
import type { Param } from "../../storage/database.ts";
import type { PortfolioSnapshotRow } from "../../storage/office/versions.ts";
import { allocation as allocationOf, limitsUsage, openPositions, portfolioSummary as summaryOf } from "../portfolio.ts";
import {
  attribution as attributionOf, equityHistoryWithDrawdown, performance as performanceOf,
} from "../performance.ts";
import type { ReadContext } from "../types.ts";

/** A position as stored in a snapshot; the other names are those older rows used. */
export type SnapshotPosition = Partial<Position> & {
  ticker?: string;
  quantity?: number;
  average_entry_price?: number;
};
/** How much of one risk limit is used. */
export type LimitUsage = {
  limit: LimitName;
  current: number;
  threshold: number;
  status: "ok" | "near" | "breach";
  detail: string;
};
/** One change of the risk limits: only the changed keys. */
export type RiskLimitsChange = {
  version: number;
  ts: string;
  actor: string;
  reason: string;
  before: Partial<RiskLimits>;
  after: Partial<RiskLimits>;
};

/** The risk limits in force now. */
const limitsOf = (context: ReadContext) => activeLimits(context.db, context.settingsAtStart.limits);

/** The limits in force, the range each may take and how much of it is used now. */
export function riskLimits(context: ReadContext) {
  const active = limitsOf(context);
  return {
    ...active,
    bounds: Object.fromEntries(
      Object.entries(THRESHOLDS).map(([name, { min, max }]) => [name, { min, max }]),
    ) as Record<LimitName, { min: number; max: number }>,
    usage: limitsUsage(context.db, context.clock(), active.limits) as LimitUsage[],
  };
}

/** The changes of the risk limits, newest first. */
export function riskLimitsHistory(context: ReadContext, args: { limit?: number } = {}) {
  return limitsHistory(context.db, args.limit ?? 50) as RiskLimitsChange[];
}

/** Every Risk Gate rule with its switch, its thresholds and whether it can be turned off. */
export function riskGateRules(context: ReadContext) {
  const active = limitsOf(context);
  const rules = Object.entries(RULE_METADATA).map(([key, meta]) => ({
    key,
    label: meta.label,
    description: meta.description,
    // system_halt has no switch: a missing one means on.
    enabled: Boolean((active.limits as Record<string, unknown>)[key] ?? true),
    locked: meta.locked,
    thresholds: meta.thresholds.map((name: LimitName) => {
      const { min, max, step, unit } = THRESHOLDS[name];
      const shown = unit as "fraction" | "days" | "count" | "ratio";
      return { key: name, value: active.limits[name], min, max, step, unit: shown };
    }),
  }));
  return { rules, version: active.version };
}

/** The headline figures of the account. */
export function portfolioSummary(context: ReadContext) {
  return summaryOf(context.db, context.clock());
}

/** The open positions. */
export function positions(context: ReadContext) {
  return openPositions(context.db, context.clock());
}

/** Weights by sector and position, with their limits. */
export function allocation(context: ReadContext) {
  return allocationOf(context.db, context.clock(), limitsOf(context).limits);
}

/** Return, risk and trade metrics of a period, against a benchmark; an unknown period throws. */
export function performance(context: ReadContext, args: { period?: string; benchmark?: string | null } = {}) {
  const benchmark = args.benchmark === undefined ? "SPY" : args.benchmark;
  return performanceOf(context.db, context.clock(), args.period ?? "1M", benchmark);
}

/** Where the profit of a period comes from; an unknown period throws. */
export function attribution(context: ReadContext, args: { period?: string } = {}) {
  return attributionOf(context.db, context.clock(), args.period ?? "1M");
}

/** The latest portfolio snapshot as the broker reported it, or null when there is none. */
export function portfolio(context: ReadContext) {
  const row = context.db.get<PortfolioSnapshotRow>(
    "SELECT ts, equity, cash, positions_json FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1",
  );
  if (!row) return null;
  return {
    ts: String(row.ts),
    equity: Number(row.equity),
    cash: Number(row.cash),
    positions: JSON.parse(row.positions_json) as SnapshotPosition[],
  };
}

/** Equity and cash over time, with the drawdown of each point. */
export function equityHistory(context: ReadContext, args: { from?: string | null; to?: string | null } = {}) {
  let sql = "SELECT ts, equity, cash FROM portfolio_snapshots WHERE 1=1";
  const params: Param[] = [];
  if (args.from) {
    sql += " AND ts >= ?";
    params.push(args.from);
  }
  if (args.to) {
    sql += " AND ts <= ?";
    params.push(args.to);
  }
  const rows = context.db.all<{ ts: string; equity: number; cash: number }>(`${sql} ORDER BY ts ASC`, ...params);
  return equityHistoryWithDrawdown(rows);
}
