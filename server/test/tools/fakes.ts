/** Fake market data and broker, and the helpers to call a tool as a model would. */

import type { ToolSpec } from "../../src/agents/types.ts";
import type { Account, Position } from "../../src/brokers/types.ts";
import { openOfficeDb } from "../../src/storage/office-db.ts";
import { toolContext } from "../../src/tools/context.ts";
import type { ToolContext } from "../../src/tools/context.ts";
import { toolsFor } from "../../src/tools/environment.ts";
import type { Bar, MarketData } from "../../src/tools/market-data.ts";

export const NOW = new Date("2026-06-01T10:00:00Z");

const BARS: Bar[] = Array.from({ length: 35 }, (_, i) => ({
  ts: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  o: 100 + i, h: 102 + i, l: 98.5 + i, c: 101 + i, v: 1000,
}));
const PRICES: Record<string, number> = { AAPL: 150, MSFT: 300 };

/** Market data that always answers with fixed values. */
export function fakeMarketData(): MarketData {
  return {
    quote: async (symbol) => ({ symbol, price: PRICES[symbol] ?? 100 }),
    ohlcv: async () => BARS,
    news: async ({ symbol, theme }) => [{ headline: `News for ${symbol ?? theme}` }],
    ratings: async () => [{ firm: "Wall St", rating: "Buy" }],
    insiders: async () => [{ name: "CEO", transaction: "Buy" }],
    financials: async (symbol) => ({ symbol, revenue: 1_000_000 }),
    ratios: async () => ({ pe: 25 }),
    earningsDates: async () => [{ date: "2026-04-15" }],
    macro: async (series) => [{ series_id: series, value: 3.2 }],
    econCalendar: async () => [{ event: "FOMC" }],
    sectorPerf: async () => [{ sector: "Technology" }],
  };
}

export type FakeBroker = ToolContext["broker"] & { account: Account; positions: Position[] };

/** A fake broker with one AAPL position. */
export function fakeBroker(): FakeBroker {
  const broker: FakeBroker = {
    account: { equity: 100_000, cash: 50_000, buying_power: 100_000 },
    positions: [{
      symbol: "AAPL", qty: 50, market_value: 7500, cost_basis: 7000, avg_entry_price: 140,
      current_price: 150, unrealized_pl: 500,
    }],
    getAccount: async () => broker.account,
    getPositions: async () => broker.positions,
    getOrders: async () => [],
  };
  return broker;
}

/** A context on an empty in-memory database that knows the sector of AAPL. */
export function setup(fields: Partial<ToolContext> = {}) {
  const db = openOfficeDb(":memory:");
  db.run(
    "INSERT INTO securities (symbol, name, sector, industry) VALUES ('AAPL', 'Apple Inc', 'Technology', 'Electronics')",
  );
  const broker = fakeBroker();
  const marketData = fakeMarketData();
  const context = toolContext({ db, marketData, broker, clock: () => NOW, ...fields });
  return { db, broker, marketData, context };
}

/** Calls the tool of an agent with checked arguments, as a runtime does; errors are thrown. */
export async function call(
  context: ToolContext, agent: string, name: string, args: object = {}, where?: { chatId?: number; cycleId?: number },
): Promise<any> {
  const tool: ToolSpec | undefined = toolsFor(context, agent, where).find((one) => one.name === name);
  if (!tool) throw new Error(`${agent} has no tool ${name}`);
  return tool.execute(tool.input.parse(args));
}


