/** Risk Gate: the deterministic rules every order must pass. It can only refuse, never change an order. */
import type { Broker, Side } from "../brokers/types.ts";
import { Decimal, dec } from "../decimal.ts";
import type { Day } from "../scheduling/tasks.ts";
import type { Database } from "../storage/database.ts";

export const HALT_REASON = "System is halted: all order submissions blocked";

/** The rules that can be switched off, by the key stored with the risk limits. The halt has no switch. */
export const RULE_KEYS = [
  "rule.no_short.enabled",
  "rule.earnings_embargo.enabled",
  "rule.max_open_positions.enabled",
  "rule.risk_per_trade.enabled",
  "rule.position_size.enabled",
  "rule.sector_exposure.enabled",
  "rule.cash_reserve.enabled",
  "rule.risk_reward.enabled",
] as const;
export type RuleKey = (typeof RULE_KEYS)[number];

export type GateOrder = {
  symbol: string;
  side: Side;
  quantity: Decimal;
  entry: Decimal;
  stop: Decimal;
  takeProfit: Decimal;
  /** Empty when unknown. */
  sector: string;
};

/** The thresholds (fractions of equity) and switches; a rule without a switch is on. */
export type GateLimits = {
  maxRiskPerTrade: Decimal;
  maxPositionSize: Decimal;
  maxSectorExposure: Decimal;
  maxOpenPositions: number;
  minCashReserve: Decimal;
  minRiskReward: Decimal;
  earningsBlackoutTradingDays: number; // 0 = off
  enabled: Partial<Record<RuleKey, boolean>>;
};

export type GatePortfolio = {
  equity: Decimal;
  cash: Decimal;
  /** Market value by upper-case symbol. */
  positions: Map<string, Decimal>;
  /** Shares held by symbol; a sell is refused for a symbol that is not here. */
  positionQuantities: Map<string, Decimal>;
  sectorMap: Map<string, string>;
  openPositionsCount: number;
};

/** What is true at this moment, apart from the money. */
export type GateConditions = {
  halted: boolean;
  today: Day;
  nextEarningsDate: Day | null;
  /** The lookup failed: not the same as "no date known". */
  earningsDateUnreadable: boolean;
};

export type RiskGateResult = { allowed: boolean; reasons: string[] };

/** Checks an order's own numbers and returns it; throws when one is missing, not a number or not positive. */
export function gateOrder(order: GateOrder): GateOrder {
  if (!order.symbol.trim()) throw new Error("symbol must not be empty");
  if (order.side !== "buy" && order.side !== "sell") throw new Error("side must be 'buy' or 'sell'");
  if (!positive(order.quantity) || !positive(order.entry)) throw new Error("quantity and entry must be positive");
  if (!positive(order.stop)) throw new Error("stop must be positive");
  if (!positive(order.takeProfit)) throw new Error("take_profit must be positive");
  return order;
}

/** True for a finite number above zero. */
const positive = (value: Decimal) => value.isFinite() && value.gt(0);

// A NaN makes every comparison false, which would let an order through: refuse to judge instead.
function checkInputs(portfolio: GatePortfolio, limits: GateLimits): void {
  if (!positive(portfolio.equity)) throw new Error("equity must be positive");
  const numbers = [
    portfolio.cash, ...portfolio.positions.values(), ...portfolio.positionQuantities.values(),
    limits.maxRiskPerTrade, limits.maxPositionSize, limits.maxSectorExposure, limits.minCashReserve,
    limits.minRiskReward,
  ];
  const counts = [portfolio.openPositionsCount, limits.maxOpenPositions, limits.earningsBlackoutTradingDays];
  if (!numbers.every((value) => value.isFinite()) || !counts.every(Number.isInteger)) {
    throw new Error("Risk Gate input is not a number");
  }
}

/** Weekdays after `start` up to and including `end`; 0 when `end` is not after `start`. */
export function tradingDaysBetween(start: Day, end: Day): number {
  let count = 0;
  const day = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || Number.isNaN(last.getTime())) throw new Error(`Unreadable day: ${start}, ${end}`);
  while (day < last) {
    day.setUTCDate(day.getUTCDate() + 1);
    const weekday = day.getUTCDay();
    if (weekday !== 0 && weekday !== 6) count += 1;
  }
  return count;
}

/** A fraction written as a percentage, such as 0.05 as "5". */
const percent = (fraction: Decimal) => fraction.times(100).toString();

type Facts = { order: GateOrder; portfolio: GatePortfolio; limits: GateLimits; conditions: GateConditions };
/** A rule returns why the order is refused, or null. */
type Rule = (facts: Facts) => string | null;

/** Refuses to sell more than the shares held, so no short sale. */
function noShort({ order, portfolio }: Facts): string | null {
  if (order.side !== "sell") return null;
  const held = portfolio.positionQuantities.get(order.symbol) ?? dec(0);
  if (held.lte(0)) return `No short allowed: no open position for symbol ${order.symbol}`;
  if (order.quantity.gt(held)) {
    return `Sell quantity ${order.quantity} exceeds held position ${held} for symbol ${order.symbol}`;
  }
  return null;
}

/** Refuses a buy too close to the company's earnings date. */
function earningsEmbargo({ order, limits, conditions }: Facts): string | null {
  const limit = limits.earningsBlackoutTradingDays;
  if (limit <= 0 || order.side !== "buy") return null;
  if (conditions.earningsDateUnreadable) return "Entry blocked: the next earnings date could not be read";
  if (conditions.nextEarningsDate === null) return null;
  const days = tradingDaysBetween(conditions.today, conditions.nextEarningsDate);
  if (days > limit) return null;
  return `Entry blocked: earnings date ${conditions.nextEarningsDate} is within ` +
    `${days} trading days (limit: <= ${limit})`;
}

// Adding to a position that already exists does not raise the count.
function maxOpenPositions({ order, portfolio, limits }: Facts): string | null {
  if (order.side !== "buy") return null;
  if (portfolio.positions.has(order.symbol) || portfolio.positionQuantities.has(order.symbol)) return null;
  if (portfolio.openPositionsCount < limits.maxOpenPositions) return null;
  return `Max open positions reached (${portfolio.openPositionsCount} >= ${limits.maxOpenPositions})`;
}

/** Refuses a buy that could lose too much of the equity if the stop is hit. */
function riskPerTrade({ order, portfolio, limits }: Facts): string | null {
  if (order.side !== "buy") return null;
  const allowed = portfolio.equity.times(limits.maxRiskPerTrade);
  const risk = order.quantity.times(order.entry.minus(order.stop));
  if (risk.lte(allowed)) return null;
  return `Risk per trade ${risk} exceeds maximum allowed ${allowed} (${percent(limits.maxRiskPerTrade)}% equity)`;
}

/** Refuses a buy that makes the position too large. */
function positionSize({ order, portfolio, limits }: Facts): string | null {
  if (order.side !== "buy") return null;
  const total = (portfolio.positions.get(order.symbol) ?? dec(0)).plus(order.quantity.times(order.entry));
  const allowed = portfolio.equity.times(limits.maxPositionSize);
  if (total.lte(allowed)) return null;
  return `Position value ${total} for ${order.symbol} exceeds maximum allowed ${allowed} ` +
    `(${percent(limits.maxPositionSize)}% equity)`;
}

/** Refuses a buy that puts too much money in one sector. */
function sectorExposure({ order, portfolio, limits }: Facts): string | null {
  if (order.side !== "buy" || !order.sector) return null;
  let total = order.quantity.times(order.entry);
  for (const [symbol, value] of portfolio.positions) {
    if ((portfolio.sectorMap.get(symbol) ?? "") === order.sector) total = total.plus(value);
  }
  const allowed = portfolio.equity.times(limits.maxSectorExposure);
  if (total.lte(allowed)) return null;
  return `Sector exposure for '${order.sector}' would reach ${total}, exceeding maximum allowed ${allowed} ` +
    `(${percent(limits.maxSectorExposure)}% equity)`;
}

/** Refuses a buy that would leave too little cash. */
function cashReserve({ order, portfolio, limits }: Facts): string | null {
  if (order.side !== "buy") return null;
  const reserve = portfolio.equity.times(limits.minCashReserve);
  const after = portfolio.cash.minus(order.quantity.times(order.entry));
  if (after.gte(reserve)) return null;
  return `Cash after order (${after}) falls below required cash reserve ${reserve} ` +
    `(${percent(limits.minCashReserve)}% equity)`;
}

/** Refuses a buy without a valid stop and target, or with too little reward for the risk. */
function riskReward({ order, limits }: Facts): string | null {
  if (order.side !== "buy") return null;
  const risk = order.entry.minus(order.stop);
  if (risk.lte(0)) return `Invalid stop: stop ${order.stop} must be strictly below entry ${order.entry}`;
  const reward = order.takeProfit.minus(order.entry);
  if (reward.lte(0)) {
    return `Invalid take_profit: take_profit ${order.takeProfit} must be strictly above entry ${order.entry}`;
  }
  // Prices are rounded to cents, so a draft sized to exactly 1.5R can give 1.4999: compare what is printed.
  const ratio = reward.div(risk).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const minimum = limits.minRiskReward;
  if (ratio.gte(minimum)) return null;
  const shown = minimum.isInteger() ? minimum.toFixed(1) : minimum.toString();
  return `Risk/Reward ratio ${ratio.toFixed(2)} is below minimum ${shown}`;
}

// The order of the reasons is the order of this list.
const RULES: [RuleKey, Rule][] = [
  ["rule.no_short.enabled", noShort],
  ["rule.earnings_embargo.enabled", earningsEmbargo],
  ["rule.max_open_positions.enabled", maxOpenPositions],
  ["rule.risk_per_trade.enabled", riskPerTrade],
  ["rule.position_size.enabled", positionSize],
  ["rule.sector_exposure.enabled", sectorExposure],
  ["rule.cash_reserve.enabled", cashReserve],
  ["rule.risk_reward.enabled", riskReward],
];

/** The risk check result: allowed only when there are no reasons against. */
const result = (reasons: string[]): RiskGateResult => ({ allowed: reasons.length === 0, reasons });

/** Judges an order and lists every rule it breaks; throws when an input is unusable (treat it as a refusal). */
export function evaluateRiskGate(
  order: GateOrder,
  portfolio: GatePortfolio,
  limits: GateLimits,
  conditions: GateConditions,
): RiskGateResult {
  const facts: Facts = { order: gateOrder(order), portfolio, limits, conditions };
  checkInputs(portfolio, limits);
  const reasons = conditions.halted ? [HALT_REASON] : [];
  for (const [key, rule] of RULES) {
    if (limits.enabled[key] === false) continue;
    const reason = rule(facts);
    if (reason !== null) reasons.push(reason);
  }
  return result(reasons);
}

/** Only the risk-per-trade rule: what a change that moves a stop further away must still respect. */
export function checkRiskPerTrade(order: GateOrder, portfolio: GatePortfolio, limits: GateLimits): RiskGateResult {
  checkInputs(portfolio, limits);
  if (limits.enabled["rule.risk_per_trade.enabled"] === false) return result([]);
  const conditions = { halted: false, today: "", nextEarningsDate: null, earningsDateUnreadable: false };
  const reason = riskPerTrade({ order: gateOrder(order), portfolio, limits, conditions });
  return result(reason === null ? [] : [reason]);
}

/**
 * The portfolio as the Risk Gate sees it, read now from the broker and the DB. It throws when anything cannot
 * be read: the caller refuses the order, it never assumes an empty or a default portfolio.
 */
export async function readGatePortfolio(
  db: Database,
  broker: Pick<Broker, "getAccount" | "getPositions">,
): Promise<GatePortfolio> {
  const [account, positions] = await Promise.all([broker.getAccount(), broker.getPositions()]);
  const sectors = db.all<{ symbol: string; sector: string | null }>("SELECT symbol, sector FROM securities");
  return {
    equity: dec(account.equity),
    cash: dec(account.cash),
    positions: new Map(positions.map((p) => [p.symbol.toUpperCase(), dec(p.market_value)])),
    positionQuantities: new Map(positions.map((p) => [p.symbol.toUpperCase(), dec(p.qty)])),
    sectorMap: new Map(sectors.flatMap((row) => (row.sector ? [[row.symbol.toUpperCase(), row.sector]] : []))),
    openPositionsCount: positions.length,
  };
}
