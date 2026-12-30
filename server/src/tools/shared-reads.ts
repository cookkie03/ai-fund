/** Tools every agent gets: ticker state, dossier, news and calendars, portfolio. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { logger } from "../log.ts";
import { logNewsUsage, queryCalendar, queryNews } from "../storage/office/news.ts";
import type { NewsItem } from "../storage/office/news.ts";
import { tickerState } from "./context.ts";
import type { Caller, ToolContext } from "./context.ts";
import { defineTool } from "./tool.ts";

const log = logger("tools.shared-reads");

const tickerInput = z.object({ ticker: z.string().describe("Ticker symbol to read state for (e.g. AAPL)") });

const calendarArgs = {
  from: z.string().nullable().default(null).describe("Start timestamp ISO"),
  to: z.string().nullable().default(null).describe("End timestamp ISO"),
};

/** Records that the agent read these news items, then returns them. */
export function readNews(context: ToolContext, caller: Caller, items: NewsItem[]): NewsItem[] {
  const { agentName: agent, chatId, cycleId } = caller;
  for (const item of items) {
    try {
      logNewsUsage(context.db, { newsId: item.id, agent, kind: "read", cycleId, chatId });
    } catch (error) {
      log.warning("Recording news usage failed", error); // the agent still gets the news
    }
  }
  return items;
}

/** The read tools of every agent. */
export function sharedReadTools(context: ToolContext, caller: Caller): ToolSpec[] {
  const { db, broker } = context;
  return [
    defineTool({
      name: "read_state",
      description: "Read shared state for a ticker (analyses, suggestions, coefficients, draft, decision).",
      input: tickerInput,
      execute: ({ ticker }) => tickerState(db, ticker.toUpperCase().trim()),
    }),
    defineTool({
      name: "news_search",
      description: "Search news archive by query, ticker, or timestamp.",
      input: z.object({
        q: z.string().nullable().default(null).describe("Search query string"),
        ticker: z.string().nullable().default(null).describe("Filter by ticker"),
        since: z.string().nullable().default(null).describe("ISO timestamp lower bound"),
        limit: z.int().min(1).max(100).default(50).describe("Maximum number of items"),
      }),
      execute: (filters) => readNews(context, caller, queryNews(db, filters)),
    }),
    defineTool({
      name: "economic_calendar",
      description: "Fetch economic calendar events.",
      input: z.object(calendarArgs),
      execute: ({ from, to }) => queryCalendar(db, { kind: "macro", fromTs: from, toTs: to }),
    }),
    defineTool({
      name: "earnings_calendar",
      description: "Fetch earnings calendar events.",
      input: z.object({
        ...calendarArgs,
        tickers: z.array(z.string()).nullable().default(null).describe("Optional list of tickers"),
      }),
      execute: ({ from, to, tickers }) => queryCalendar(db, { kind: "earnings", fromTs: from, toTs: to, tickers }),
    }),
    defineTool({
      name: "read_dossier",
      description: "Read the ticker dossier and senior colleague notes.",
      input: tickerInput,
      execute: ({ ticker }) => {
        const row = db.get<{ document_json: string }>(
          "SELECT document_json FROM dossier_versions WHERE ticker = ? ORDER BY version DESC LIMIT 1",
          ticker.toUpperCase().trim(),
        );
        return row ? JSON.parse(row.document_json) : {};
      },
    }),
    defineTool({
      name: "read_portfolio",
      description: "Read portfolio account equity, cash, positions, and open/recent orders.",
      input: z.object({}),
      execute: async () => ({
        account: await broker.getAccount(),
        positions: await broker.getPositions(),
        orders: await broker.getOrders(),
      }),
    }),
  ];
}
