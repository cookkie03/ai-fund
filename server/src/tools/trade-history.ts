/** The read-only search over closed trades and their reviews. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { hasResult, tradeFacts, tradePnl } from "../analysis/trade-results.ts";
import { closedTrades, latestTradeReviews, lucaOpinion } from "../storage/office/reviews.ts";
import type { ToolContext } from "./context.ts";
import { defineTool } from "./tool.ts";

const MAX_ROWS = 20;

/** The trade search of the ticker agents and the Portfolio Manager. */
export function tradeHistoryTools({ db }: ToolContext): ToolSpec[] {
  return [
    defineTool({
      name: "search_trades",
      description:
        "Search closed trades and their reviews, newest first (at most 20 short rows). " +
        "Pass trade_id alone for the full detail of one trade.",
      input: z.object({
        trade_id: z.int().positive().nullable().default(null),
        ticker: z.string().nullable().default(null),
        exit_reason: z.enum(["tp", "sl", "pm_sell", "expired", "reconciled_unknown"]).nullable().default(null),
        result: z.enum(["win", "loss"]).nullable().default(null),
        closed_from: z.iso.date().nullable().default(null).describe("First closing day, YYYY-MM-DD"),
        closed_to: z.iso.date().nullable().default(null).describe("Last closing day, YYYY-MM-DD"),
      }),
      execute: (args) => {
        const trades = closedTrades(db, {
          tradeId: args.trade_id,
          ticker: args.ticker,
          exitReason: args.exit_reason,
          closedFrom: args.closed_from,
          closedTo: args.closed_to,
        }).filter((trade) => hasResult(tradePnl(trade), args.result));

        const rows = trades.slice(0, MAX_ROWS).map((trade) => {
          const reviews = latestTradeReviews(db, trade.id);
          const byAgent = reviews.find((review) => review.author.startsWith("ticker:"));
          const row = {
            trade_id: trade.id,
            ticker: trade.ticker,
            closed: trade.closed_ts,
            ...tradeFacts(trade),
            decision_quality: byAgent?.decision_quality ?? "to be reviewed",
            lesson: byAgent?.lesson ?? null,
          };
          if (args.trade_id === null) return row;
          return {
            ...row,
            agent_reason: trade.agent_reason || "not recorded",
            portfolio_manager_reason: trade.decision_reason || "not recorded",
            reviews: byAgent ? [byAgent] : [],
            luca_opinion: lucaOpinion(reviews) || "none",
          };
        });
        return { found: trades.length, trades: rows };
      },
    }),
  ];
}
