/** The read tools of the Bridge about money: portfolio, orders, trades, performance and risk limits. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { brokerOrders, orders, trades } from "../runtime/reads/orders.ts";
import {
  portfolio, portfolioSummary, positions, riskLimits, riskLimitsHistory,
} from "../runtime/reads/portfolio.ts";
import { defineTool } from "../tools/tool.ts";
import type { BridgeContext } from "./context.ts";

const limit = z.int().min(1).max(200).default(50);
const nothing = z.object({});

/** Equity, cash, profit and loss and open positions; "empty" before the first broker snapshot. */
function readPortfolio(context: BridgeContext) {
  if (!portfolio(context)) return { status: "empty", equity: 0, cash: 0, positions: [] };
  const summary = portfolioSummary(context);
  return {
    account_equity: summary.equity,
    cash: summary.cash,
    unrealized_pnl: summary.unrealized_pnl,
    realized_pnl_today: summary.realized_pnl_today,
    positions_count: summary.positions_count,
    positions: positions(context).map((position) => ({
      ticker: position.ticker,
      qty: position.qty,
      avg_entry: position.avg_entry_price,
      current_price: position.current_price,
      unrealized_pnl: position.unrealized_pnl,
      weight: position.weight,
    })),
  };
}

/** The money reads. */
export function bridgeAccountReads(context: BridgeContext): ToolSpec[] {
  return [
    defineTool({
      name: "read_portfolio",
      description: "Read current portfolio equity, cash, unrealized/realized P&L, and open positions.",
      input: nothing,
      execute: () => readPortfolio(context),
    }),
    defineTool({
      name: "read_orders",
      description:
        "Read the orders AI Fund created, with status filter (e.g. pending_approval, filled, rejected). " +
        "Stops, targets and orders placed elsewhere are not here: use read_broker_orders.",
      input: z.object({
        status: z.string().nullable().default(null)
          .describe("Filter by status (e.g. pending_approval, filled, rejected)"),
        limit,
      }),
      execute: (args) =>
        orders(context, args).map((order) => ({
          id: order.id,
          ticker: order.ticker,
          action: order.side,
          order_type: order.order_type,
          qty: order.qty,
          limit_price: order.limit_price,
          status: order.status,
          submitted_at: order.created_ts,
        })),
    }),
    defineTool({
      name: "read_broker_orders",
      description:
        "Read every order open at the broker now, stops and targets included. " +
        "Use it before saying which orders are open.",
      input: nothing,
      execute: () => brokerOrders(context, { status: "open", limit: 200 }),
    }),
    defineTool({
      name: "read_trades",
      description: "Read trade history and execution logs with optional status and ticker filter.",
      input: z.object({
        status: z.string().nullable().default(null).describe("Filter by status (e.g. open, closed)"),
        ticker: z.string().nullable().default(null).describe("Filter by ticker symbol"),
        limit,
      }),
      execute: (args) =>
        trades(context, args).map((trade) => ({
          id: trade.id,
          ticker: trade.ticker,
          status: trade.closed_ts === null ? "open" : "closed",
          opened_ts: trade.opened_ts,
          closed_ts: trade.closed_ts,
          qty: trade.qty,
          entry_price: trade.entry_price,
          exit_price: trade.exit_price,
          pnl: trade.pnl,
          r_multiple: trade.r_multiple,
        })),
    }),
    defineTool({
      name: "read_performance",
      description: "Read portfolio performance summary and risk limit utilization.",
      input: nothing,
      execute: () => ({ portfolio: portfolio(context), risk_limits: riskLimits(context) }),
    }),
    defineTool({
      name: "read_risk_limits",
      description: "Read active risk limits and recent risk limit revision history.",
      input: nothing,
      execute: () => ({ active: riskLimits(context), versions: riskLimitsHistory(context, { limit: 5 }) }),
    }),
  ];
}
