/** The running office of one account: its parts, its background work and the context handed to the tools. */
import type { AgentHarness } from "../agents/types.ts";
import { toIso } from "../clock.ts";
import type { Env } from "../config/env.ts";
import { officeSettingsSchema, type OfficeSettings } from "../config/office-settings.ts";
import type { OrderFlow } from "../execution/order-types.ts";
import { activeGateLimits } from "../execution/risk-limits.ts";
import { logger } from "../log.ts";
import type { TradingCalendar } from "../scheduling/tasks.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import type { RegistryWriter } from "../storage/registry.ts";
import { toolContext, type ToolContext } from "../tools/context.ts";
import type { MarketData } from "../tools/market-data.ts";

const log = logger("workflows.context");

/** The Agent Office of one account. The database, broker and clock are those of its order flow. */
export type Office = {
  db: OfficeDb;
  flow: OrderFlow;
  harness: AgentHarness;
  marketData: MarketData;
  /** Absent means Monday to Friday. */
  calendar?: TradingCalendar;
  /** Replaced by the runtime when settings are saved from the cockpit. */
  settings: OfficeSettings;
  /** Without the changes saved from the cockpit: what "default" means in the Settings page. */
  factorySettings: OfficeSettings;
  /** Records tokens and cost of the model replies; null records nothing. */
  registry: RegistryWriter | null;
  /** Account variables with the default LLM (LLM_BASE_URL, LLM_MODEL); absent reads the process ones. */
  env?: Env;
  /** Waits between two attempts of an agent run. */
  sleep: (ms: number) => Promise<void>;
  /** Aborted when AI Fund stops: agents at work end and their cycles stay open. */
  stopping: AbortController;
  /** Cycles a run of this process owns. */
  liveCycles: Set<number>;
  /** Work started and not yet finished. */
  pending: Set<Promise<unknown>>;
  /** Runs at most `max_parallel` pieces of background work at a time. */
  pool: <T>(work: () => Promise<T>) => Promise<T>;
};

/** A new office; `settings` default to the factory ones. */
export function createOffice(parts: {
  flow: OrderFlow;
  harness: AgentHarness;
  marketData: MarketData;
  calendar?: TradingCalendar;
  settings?: OfficeSettings;
  registry?: RegistryWriter | null;
  env?: Env;
  sleep?: (ms: number) => Promise<void>;
}): Office {
  const settings = parts.settings ?? officeSettingsSchema.parse({});
  return {
    db: parts.flow.db,
    flow: parts.flow,
    harness: parts.harness,
    marketData: parts.marketData,
    calendar: parts.calendar,
    settings,
    factorySettings: settings,
    registry: parts.registry ?? null,
    env: parts.env,
    sleep: parts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    stopping: new AbortController(),
    liveCycles: new Set(),
    pending: new Set(),
    pool: createPool(settings.max_parallel),
  };
}

/** Makes a queue that lets at most `size` jobs run at the same time. */
function createPool(size: number): Office["pool"] {
  let free = size;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      await null; // the caller finishes its own writes before the work starts
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

/** Starts work on the pool and keeps track of it; its failure is logged, and also given to who awaits it. */
export function startWork<T>(office: Office, label: string, work: () => Promise<T>): Promise<T | "interrupted"> {
  const promise = office.pool(async () => (office.stopping.signal.aborted ? "interrupted" : work()));
  office.pending.add(promise);
  promise
    .catch((error) => log.error(`${label} failed`, error))
    .finally(() => office.pending.delete(promise));
  return promise;
}

/** Waits until no background work is left. */
export async function settled(office: Office): Promise<void> {
  while (office.pending.size > 0) await Promise.allSettled([...office.pending]);
}

/** The current time of the office as stored text. */
export function nowText(office: Office): string {
  return toIso(office.flow.clock());
}

/** What the agent tools work with, built from the current settings. */
export function toolContextFor(office: Office): ToolContext {
  const { db, settings } = office;
  return toolContext({
    db,
    marketData: office.marketData,
    broker: office.flow.broker,
    clock: office.flow.clock,
    ...(office.calendar && { calendar: office.calendar }),
    minTradingDays: settings.scheduled_task_min_days,
    maxTradingDays: settings.scheduled_task_max_days,
    barTimeframe: settings.market.bar_timeframe,
    maxPositionFraction: () => activeGateLimits(db, settings.limits).maxPositionSize,
  });
}

/** Whether the name is one of the Portfolio Manager. */
export function isPortfolioManager(agent: string): boolean {
  return ["pm", "portfolio_manager"].includes(agent.toLowerCase().trim());
}
