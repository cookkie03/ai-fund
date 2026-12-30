/** Orders in every state, open and closed trades with their reviews, a year of equity and the risk limits. */
import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { draftHash, orderDraft, type DraftText } from "../../src/execution/order-draft.ts";
import { updateRiskLimits } from "../../src/execution/risk-limits.ts";
import {
  closeTrade, insertOrder, insertOrderEvent, insertTrade, type ApprovalStatus, type ExitReason,
} from "../../src/storage/office/orders.ts";
import { insertTradeReview } from "../../src/storage/office/reviews.ts";
import { insertPortfolioSnapshot } from "../../src/storage/office/versions.ts";
import type { Seed } from "./index.ts";

const DAY = 1440; // minutes

// ticker, shares, days held, who proposed it
const OPEN: [string, number, number, string][] = [
  ["AAPL", 40, 4, "technical_analyst"],
  ["LLY", 6, 9, "portfolio_manager"],
  ["GOOGL", 30, 6, "market_analyst"],
  ["META", 14, 12, "portfolio_manager"],
  ["JPM", 35, 17, "fundamental_analyst"],
  ["XOM", 60, 3, "market_analyst"],
];

// ticker, side, approval, status, shares, minutes ago, reason of the last event
const ORDERS: [string, "buy" | "sell", ApprovalStatus, string, number, number, string?][] = [
  ["NVDA", "buy", "pending", "pending", 40, 38],
  ["AMD", "buy", "pending", "pending", 45, 12],
  ["MSFT", "buy", "approved", "submitted", 18, 300],
  ["JPM", "buy", "rejected", "rejected", 30, DAY + 180, "Risk/reward below the minimum"],
  ["XOM", "sell", "auto", "cancelled", 40, 2 * DAY, "Cancelled from the cockpit"],
  ["TSLA", "buy", "expired", "cancelled", 20, 3 * DAY, "Nobody approved it in time"],
];

const REASONS: ExitReason[] = ["tp", "sl", "tp", "pm_sell", "sl", "expired"];
const MOVE: Record<string, number> = { tp: 0.06, sl: -0.03, pm_sell: 0.01, expired: -0.005 };

/** Stores one order with its history of events; prices are set around the price of that moment. */
function addOrder(
  seed: Seed, key: string, ticker: string, side: "buy" | "sell", shares: number, minutesAgo: number,
  approval: ApprovalStatus, status: string, reason?: string,
): { id: number; entry: number } {
  const { db, at, price } = seed;
  const entry = price(ticker, minutesAgo, side === "buy" ? 0.99 : 1.01);
  const direction = side === "buy" ? 1 : -1;
  const text: DraftText = {
    symbol: ticker, side,
    entry: entry.toFixed(2),
    stop: (entry * (1 - 0.04 * direction)).toFixed(2),
    take_profit: (entry * (1 + 0.08 * direction)).toFixed(2),
    quantity: String(shares),
    risk_reward: "2",
    risk_amount: (entry * 0.04 * shares).toFixed(2),
    notional: (entry * shares).toFixed(2),
    atr: (entry * 0.02).toFixed(2),
  };
  const sent = ["submitted", "filled"].includes(status);
  const id = insertOrder(db, {
    ticker, side, status, approvalStatus: approval,
    draft: text, draftHash: draftHash(orderDraft(text)),
    clientOrderId: `seed-${key}`, brokerOrderId: sent ? `broker-${key}` : null, createdTs: at(minutesAgo),
  });
  const events = ["created", ...(sent ? ["submitted"] : []), ...(status === "submitted" ? [] : [status])];
  if (status === "pending") events.pop();
  events.forEach((event, index) => {
    const detail = index === events.length - 1 && reason ? { reason } : { price: entry, qty: shares };
    insertOrderEvent(db, { orderId: id, event, detail, ts: at(minutesAgo - index) });
  });
  return { id, entry };
}

/** The positions held now, as trades and as the broker lists them. */
function openPositions(seed: Seed) {
  const { db, at, price } = seed;
  return OPEN.map(([symbol, qty, days, proposedBy]) => {
    const { id, entry } = addOrder(seed, `open-${symbol}`, symbol, "buy", qty, days * DAY, "auto", "filled");
    const current = price(symbol);
    const stop = Math.round(Math.min(entry * 0.96, current * 0.96) * 100) / 100;
    const target = Math.round(Math.max(entry * 1.08, current * 1.05) * 100) / 100;
    insertTrade(db, {
      ticker: symbol, entryOrderId: id, entryPrice: entry, qty, proposedBy,
      openedTs: at(days * DAY), stopPrice: stop, targetPrice: target, initialStop: stop,
      events: symbol === "LLY" ? [{ event: "trail_armed", stop, ts: at(DAY) }] : [],
    });
    return {
      symbol, qty,
      avg_entry_price: entry,
      current_price: current,
      market_value: Math.round(current * qty * 100) / 100,
      unrealized_pl: Math.round((current - entry) * qty * 100) / 100,
    };
  });
}

/** Trades closed during the last year, for each reason of exit; the newest ones have reviews. */
function closedTrades(seed: Seed): void {
  const { db, at } = seed;
  const tickers = ["AAPL", "NVDA", "MSFT", "AMD", "JPM", "XOM", "LLY", "TSLA"];
  for (let index = 0; index < 24; index++) {
    const ticker = tickers[index % tickers.length]!;
    const closedDays = index < 5 ? index + 0.5 : index * 14;
    const opened = (closedDays + 3 + (index % 9)) * DAY;
    const { id, entry } = addOrder(seed, `closed-${index}`, ticker, "buy", 10 + index, opened, "auto", "filled");
    const reason = REASONS[index % REASONS.length]!;
    const exit = Math.round(entry * (1 + MOVE[reason]!) * 100) / 100;
    const tradeId = insertTrade(db, {
      ticker, entryOrderId: id, entryPrice: entry, qty: 10 + index, openedTs: at(opened),
      initialStop: Math.round(entry * 96) / 100, stopPrice: Math.round(entry * 96) / 100,
      proposedBy: index === 7 ? null : OPEN[index % OPEN.length]![3],
    });
    closeTrade(db, {
      tradeId, exitReason: reason, exitPrice: exit, closedTs: at(closedDays * DAY), closedQty: 10 + index,
      realizedPnl: Math.round((exit - entry) * (10 + index) * 100) / 100,
    });
    if (index > 2) continue;
    insertTradeReview(db, {
      tradeId, author: `ticker:${ticker}`, decisionQuality: "good", ts: at(closedDays * DAY - 10),
      reasoning: "The entry followed the plan.", lesson: "Wait for volume confirmation.", evidence: {},
    });
    if (index > 0) continue;
    insertTradeReview(db, {
      tradeId, author: "luca", decisionQuality: "mixed", ts: at(30),
      reasoning: "The size was too large.", lesson: null, evidence: {},
    });
  }
}

/** Writes what the Portfolio and Decisions pages show. */
export function seedPortfolio(seed: Seed): void {
  const { db, at, date } = seed;
  const positions = openPositions(seed);
  closedTrades(seed);
  for (const [ticker, side, approval, status, shares, minutesAgo, reason] of ORDERS) {
    addOrder(seed, `${status}-${ticker}`, ticker, side, shares, minutesAgo, approval, status, reason);
  }

  // Cash is a little more than what is invested, so that the Risk Gate lets a new buy through.
  const invested = positions.reduce((sum, position) => sum + position.market_value, 0);
  const cash = Math.round(invested * 1.1);
  for (let days = 400; days > 0; days--) {
    if (date(days * DAY).getUTCDay() % 6 === 0) continue;
    const equity = Math.round((invested + cash) * (1 - days * 0.0004 + 0.015 * Math.sin(days / 9)));
    insertPortfolioSnapshot(db, { equity, cash: Math.round(equity * 0.55), ts: at(days * DAY) });
  }
  insertPortfolioSnapshot(db, { equity: Math.round(invested + cash), cash, positions, ts: at(3) });

  const limits = officeSettingsSchema.parse({}).limits;
  updateRiskLimits(db, limits, { max_sector_fraction: 0.35 }, "Giving Technology more room", "cockpit");
}
