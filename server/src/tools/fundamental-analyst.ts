/** The tools of the Fundamental Analyst: statements, ratios and earnings dates. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import type { ToolContext } from "./context.ts";
import { defineTool } from "./tool.ts";

const input = z.object({ ticker: z.string().describe("Ticker symbol") });

/** The Fundamental Analyst's own tools. */
export function fundamentalAnalystTools({ marketData }: ToolContext): ToolSpec[] {
  return [
    defineTool({
      name: "financials",
      description:
        "Key lines of income statement, balance sheet and cash flow: 3 years and 5 quarters, newest first. " +
        "null and not_reported mean the value is unknown, not zero. Payments are negative.",
      input,
      execute: ({ ticker }) => marketData.financials(ticker.toUpperCase().trim()),
    }),
    defineTool({
      name: "ratios",
      description: "Fetch financial ratios for a ticker.",
      input,
      execute: ({ ticker }) => marketData.ratios(ticker.toUpperCase().trim()),
    }),
    defineTool({
      name: "earnings_dates",
      description: "Fetch upcoming earnings dates and recent surprise history.",
      input,
      execute: ({ ticker }) => marketData.earningsDates(ticker.toUpperCase().trim()),
    }),
  ];
}
