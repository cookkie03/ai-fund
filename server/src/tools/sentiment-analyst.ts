/** The tools of the Sentiment Analyst: news, ratings and insider trades of a ticker. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { queryNews } from "../storage/office/news.ts";
import type { Caller, ToolContext } from "./context.ts";
import { readNews } from "./shared-reads.ts";
import { defineTool } from "./tool.ts";

const ticker = z.string().describe("Ticker symbol");

/** The Sentiment Analyst's own tools. */
export function sentimentAnalystTools(context: ToolContext, caller: Caller): ToolSpec[] {
  const { db, marketData } = context;
  return [
    defineTool({
      name: "news_by_ticker",
      description: "Fetch recent news articles for a specific ticker.",
      input: z.object({ ticker, limit: z.int().min(1).max(100).default(10).describe("Maximum number of news items") }),
      execute: ({ ticker, limit }) => {
        const items = queryNews(db, { ticker, limit });
        // A vendor error reaches the agent as a tool error: an empty list would read as "no news".
        if (items.length === 0) return marketData.news({ symbol: ticker.toUpperCase().trim(), limit });
        return readNews(context, caller, items);
      },
    }),
    defineTool({
      name: "ratings",
      description: "Fetch analyst ratings for a ticker.",
      input: z.object({ ticker }),
      execute: ({ ticker }) => marketData.ratings(ticker.toUpperCase().trim()),
    }),
    defineTool({
      name: "insiders",
      description: "Fetch insider trading transactions for a ticker.",
      input: z.object({ ticker, limit: z.int().min(1).max(100).default(20).describe("Maximum number of transactions") }),
      execute: ({ ticker, limit }) => marketData.insiders(ticker.toUpperCase().trim(), limit),
    }),
  ];
}
