/** The tools of the Risk Analyst: the risk of the portfolio and the current order draft. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { pySum } from "../analysis/portfolio-metrics.ts";
import { roundHalfEven } from "../analysis/trade-results.ts";
import type { Position } from "../brokers/types.ts";
import { parseDraftJson } from "../execution/order-draft.ts";
import { logger } from "../log.ts";
import type { ToolContext } from "./context.ts";
import { currentDraft } from "./drafting.ts";
import { defineTool } from "./tool.ts";

const log = logger("tools.risk-analyst");

/** What the open buy orders' stops leave at risk; a stop that cannot be read is listed, not counted as zero. */
function openRisk(context: ToolContext, positions: Position[]) {
  let total = 0;
  const unknown: string[] = [];
  for (const { symbol, qty, avg_entry_price: entry } of positions) {
    const order = context.db.get<{ draft_json: string | null }>(
      "SELECT draft_json FROM orders WHERE ticker = ? AND side = 'buy' " +
        "AND status IN ('submitted', 'approved', 'open') ORDER BY id DESC LIMIT 1",
      symbol,
    );
    if (!order?.draft_json) continue;
    try {
      const stop = parseDraftJson(order.draft_json).stop;
      if (!stop) continue;
      const price = Number(stop);
      if (!Number.isFinite(price)) throw new Error(`Not a price: ${stop}`);
      if (entry !== null && entry > price) total += (entry - price) * qty;
    } catch (error) {
      log.warning(`Stop of the open ${symbol} order unreadable`, error);
      unknown.push(symbol);
    }
  }
  return { open_risk: roundHalfEven(total, 2), open_risk_unknown: unknown };
}

/** The correlation of the last returns of two symbols; 0 with fewer than two. */
function correlation(first: number[], second: number[]): number {
  const count = Math.min(first.length, second.length);
  if (count < 2) return 0;
  const x = first.slice(-count);
  const y = second.slice(-count);
  const meanX = pySum(x) / count;
  const meanY = pySum(y) / count;
  const together = pySum(x.map((value, i) => (value - meanX) * (y[i]! - meanY)));
  const spreadX = pySum(x.map((value) => (value - meanX) ** 2));
  const spreadY = pySum(y.map((value) => (value - meanY) ** 2));
  if (spreadX <= 0 || spreadY <= 0) return 0;
  return roundHalfEven(Math.max(-1, Math.min(1, together / (spreadX * spreadY) ** 0.5)), 4);
}

/** The pairwise correlations of the daily returns, and the symbols whose bars could not be read. */
async function correlations(context: ToolContext, symbols: string[]) {
  const returns = new Map<string, number[]>();
  const unknown: string[] = [];
  for (const symbol of symbols) {
    try {
      const closes = (await context.marketData.ohlcv(symbol, "1d", 30)).map((bar) => bar.c);
      returns.set(symbol, closes.slice(1).flatMap((close, i) => (closes[i]! > 0 ? [(close - closes[i]!) / closes[i]!] : [])));
    } catch (error) {
      log.warning(`No daily bars for ${symbol}: left out of the correlations`, error);
      unknown.push(symbol);
    }
  }
  const matrix = Object.fromEntries(symbols.map((first) => [
    first,
    Object.fromEntries(symbols.map((second) => [
      second,
      first === second ? 1 : correlation(returns.get(first) ?? [], returns.get(second) ?? []),
    ])),
  ]));
  return { matrix, unknown };
}

/** The Risk Analyst's own tools. */
export function riskAnalystTools(context: ToolContext): ToolSpec[] {
  const { db, broker } = context;
  return [
    defineTool({
      name: "portfolio_risk",
      description: "Analyze portfolio risks: exposures, concentration, open risk, and correlations (US 85).",
      input: z.object({}),
      execute: async () => {
        const { equity, cash } = await broker.getAccount();
        const positions = await broker.getPositions();
        const sectorExposures: Record<string, number> = {};
        const summaries = positions.map(({ symbol, market_value }) => {
          const row = db.get<{ sector: string | null }>("SELECT sector FROM securities WHERE UPPER(symbol) = UPPER(?)", symbol);
          const sector = row?.sector || "Unknown";
          sectorExposures[sector] = (sectorExposures[sector] ?? 0) + market_value;
          return { symbol, market_value, concentration: equity > 0 ? market_value / equity : 0, sector };
        });
        const { matrix, unknown } = await correlations(context, positions.map((position) => position.symbol));
        return {
          equity,
          cash,
          cash_reserve_fraction: equity > 0 ? cash / equity : 0,
          total_exposure: summaries.reduce((total, position) => total + position.market_value, 0),
          open_positions_count: positions.length,
          ...openRisk(context, positions),
          positions: summaries,
          sector_exposures: sectorExposures,
          correlations: matrix,
          // A correlation of 0 is also what "not read" gives: say which ones were not read.
          ...(unknown.length > 0 ? { correlations_unknown: unknown } : {}),
        };
      },
    }),
    defineTool({
      name: "current_draft",
      description: "Inspect the current calculated order draft for a ticker.",
      input: z.object({ ticker: z.string().describe("Ticker symbol") }),
      execute: ({ ticker }) => currentDraft(context, ticker.toUpperCase().trim()),
    }),
  ];
}
