/** What the agent tools work with, and the small reads and writes several of them share. */
import type { Broker } from "../brokers/types.ts";
import { systemClock, toIso } from "../clock.ts";
import type { Clock } from "../clock.ts";
import type { Decimal } from "../decimal.ts";
import { logger } from "../log.ts";
import type { TradingCalendar } from "../scheduling/tasks.ts";
import { getAgent } from "../storage/office/agents.ts";
import { getCycle } from "../storage/office/cycles.ts";
import { getTickerState, parseStateJson } from "../storage/office/tickers.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import type { MarketData } from "./market-data.ts";

const log = logger("tools.context");

export type ToolContext = {
  db: OfficeDb;
  marketData: MarketData;
  /** Reads only: no tool sends or changes an order. */
  broker: Pick<Broker, "getAccount" | "getPositions" | "getOrders">;
  clock: Clock;
  calendar: TradingCalendar;
  minTradingDays: number;
  maxTradingDays: number;
  barTimeframe: string;
  /** Risk Gate limit of one position as a fraction of equity; `null` or absent means no limit. */
  maxPositionFraction?: () => Decimal.Value | null;
};

/** Who is calling a tool. */
export type Caller = { agentName: string; role: string; chatId: number | null; cycleId: number | null };

/** The shared document of a ticker; its keys are the stored ones. */
export type TickerState = Record<string, any>;

/** True from Monday to Friday. */
function isWeekday(day: string): boolean {
  return new Date(`${day}T00:00:00Z`).getUTCDay() % 6 !== 0;
}

/** A context with the default clock, calendar (Monday to Friday), check days and bar size. */
export function toolContext(
  fields: Pick<ToolContext, "db" | "marketData" | "broker"> & Partial<ToolContext>,
): ToolContext {
  const defaults = {
    clock: systemClock,
    calendar: isWeekday,
    minTradingDays: 1,
    maxTradingDays: 60,
    barTimeframe: "1h",
  };
  return { ...defaults, ...fields };
}

/** The current time as stored in the database. */
export function nowIso(context: ToolContext): string {
  return toIso(context.clock());
}

/** The state of a ticker, or an empty one; throws when the stored state is unreadable. */
export function tickerState(db: OfficeDb, ticker: string): TickerState {
  const empty = { ticker: ticker.toUpperCase(), analyses: {}, suggestions: {}, coefficients: {}, draft: null, decision: null };
  return parseStateJson(getTickerState(db, ticker)) ?? empty;
}

/** The role that an agent name stands for, or null. */
function roleIn(name: string): string | null {
  if (name === "pm" || name === "portfolio_manager") return "pm";
  const role = ["market", "sentiment", "technical", "fundamental", "risk"].find((word) => name.includes(word));
  if (role) return `${role}_analyst`;
  return name.includes("subagent") ? "subagent" : null;
}

/** The role of an agent name, which decides its tools: "ticker:AAPL" is a "ticker_agent". */
export function normalizeRole(db: OfficeDb, agentName: string): string {
  const name = agentName.toLowerCase().trim();
  if (name.startsWith("ticker:")) return "ticker_agent";
  const known = roleIn(name);
  if (known) return known;
  const registered = getAgent(db, agentName)?.role.toLowerCase().trim();
  return registered ? (roleIn(registered) ?? registered) : name;
}

/** Counts one message of a cycle against its budget. */
export function countCycleMessage(db: OfficeDb, cycleId: number | null): void {
  if (cycleId === null) return;
  const cycle = getCycle(db, cycleId);
  if (!cycle) return;
  let used: Record<string, number> = {};
  try {
    used = JSON.parse(cycle.budget_used_json || "{}");
  } catch (error) {
    log.warning("Cycle budget usage unreadable", error);
  }
  used.messages = (used.messages ?? 0) + 1;
  used.total = (used.total ?? 0) + 1;
  db.run("UPDATE cycles SET budget_used_json = ? WHERE id = ?", JSON.stringify(used), cycleId);
}

/** An ISO date or date and time; without a zone it is read as UTC. `null` when it is not one. */
export function parseWhen(text: string): { date: Date; hasZone: boolean } | null {
  const match = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d)(?::(\d\d)(?::(\d\d(?:\.\d+)?))?)?(Z|[+-]\d\d(?::?\d\d)?)?)?$/.exec(text);
  if (!match) return null;
  const [, day, hour = "00", minute = "00", second = "00", zone] = match;
  const offset = !zone || zone === "Z" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3).replace(":", "") || "00"}`;
  const date = new Date(`${day}T${hour}:${minute}:${second}${offset}`);
  const midnight = new Date(`${day}T00:00:00Z`); // JavaScript turns 30 February into March
  if (Number.isNaN(date.getTime()) || midnight.toISOString().slice(0, 10) !== day) return null;
  return { date, hasZone: zone !== undefined };
}
