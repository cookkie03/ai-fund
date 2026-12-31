/** Closed trades with their facts, the reasons of their entry and every review of them. */
import { hasResult, tradeFacts, tradePnl } from "../../analysis/trade-results.ts";
import type { ExitReason, TradeRow } from "../../storage/office/orders.ts";
import { closedTrades as selectClosedTrades, type TradeReviewRow } from "../../storage/office/reviews.ts";
import type { ReadContext } from "../types.ts";

/** The result of a closed trade; a figure that was not recorded says "unknown". */
export type TradeFacts = {
  entry_price: number;
  exit_price: number | "unknown";
  exit_reason: ExitReason | null;
  pnl: number | "unknown";
  multiple_of_initial_risk: number | "unknown";
  days: number;
};
export type TradeReview = Pick<
  TradeReviewRow, "author" | "version" | "ts" | "decision_quality" | "reasoning" | "lesson"
>;

/** How many closed trades match the filters, and the newest `limit` of them with their facts. */
export function closedTrades(
  context: ReadContext,
  args: {
    result?: "win" | "loss" | null;
    ticker?: string | null;
    exit_reason?: string | null;
    closed_from?: string | null; // YYYY-MM-DD
    closed_to?: string | null;
    limit?: number;
  } = {},
) {
  const found = selectClosedTrades(context.db, {
    ticker: args.ticker,
    exitReason: args.exit_reason,
    closedFrom: args.closed_from,
    closedTo: args.closed_to,
  }).filter((trade) => hasResult(tradePnl(trade), args.result ?? null));
  const trades = found.slice(0, args.limit ?? 12).map((trade) => ({
    id: trade.id,
    ticker: trade.ticker,
    closed_ts: trade.closed_ts!, // only closed trades are selected
    proposed_by: trade.proposed_by,
    ...(tradeFacts(trade) as TradeFacts),
  }));
  return { found: found.length, trades };
}

/** Facts, reasons and reviews of a closed trade; null when it is open or does not exist. */
export function tradeReviews(context: ReadContext, args: { trade_id: number }) {
  type Reviewed = TradeRow & {
    closed_ts: string;
    agent_reason: string | null;
    decision_reason: string | null;
    agent_review_expected: number | null;
  };
  const trade = context.db.get<Reviewed>(
    `SELECT t.*, p.reason AS agent_reason, p.decision_reason,
            julianday(t.closed_ts) >= (SELECT julianday(applied_at) FROM schema_version WHERE version = 18)
                AS agent_review_expected
     FROM trades t JOIN orders o ON o.id = t.entry_order_id LEFT JOIN proposals p ON p.id = o.proposal_id
     WHERE t.id = ? AND t.closed_ts IS NOT NULL`,
    args.trade_id,
  );
  if (!trade) return null;
  const reviews = context.db.all<TradeReview>(
    `SELECT author, version, ts, decision_quality, reasoning, lesson FROM trade_reviews
     WHERE trade_id = ? ORDER BY author NOT LIKE 'ticker:%', author, version DESC`,
    args.trade_id,
  );
  return {
    trade_id: trade.id,
    ticker: trade.ticker,
    opened_ts: trade.opened_ts,
    closed_ts: trade.closed_ts,
    ...(tradeFacts(trade) as TradeFacts),
    agent_reason: trade.agent_reason,
    portfolio_manager_reason: trade.decision_reason,
    // Trades closed before reviews existed never get one from the agent.
    agent_review_expected: Boolean(trade.agent_review_expected),
    reviews,
  };
}
