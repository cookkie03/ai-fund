/** The invented orders, trades and their reviews. */
import type { ReadAnswer } from "../client.ts"
import { ago, DAY, HOUR, MIN, NotFound, round, type DemoReads } from "./base.ts"
import { LEDGER } from "./portfolio.ts"
import { state } from "./state.ts"

type Order = ReadAnswer<"orders">[number]
type Trade = ReadAnswer<"trades">[number]
type ClosedTrade = ReadAnswer<"closed_trades">["trades"][number]

/** The history of an order: created, checked, then waiting for you or sent to the broker. */
const orderEvents = (id: number, pending: boolean): Order["events"] => [
  { id: 1, order_id: id, ts: ago(42 * MIN), event: "created", detail: { actor: "portfolio_manager" } },
  { id: 2, order_id: id, ts: ago(40 * MIN), event: "risk_gate_passed", detail: {} },
  pending
    ? { id: 3, order_id: id, ts: ago(38 * MIN), event: "awaiting_approval", detail: { approval: "manual" } }
    : { id: 3, order_id: id, ts: ago(36 * MIN), event: "submitted", detail: { broker: "paper" } },
]

/** One order with the draft it was made from; an exit has no stop and no target. */
function order(
  id: number, ticker: string, side: Order["side"], qty: number, entry: number, stop: number | null, target: number | null,
  status: string, approval: Order["approval_status"], age: number,
): Order {
  return {
    id, ticker, side, qty, order_type: "limit", limit_price: entry, stop_loss: stop, take_profit: target,
    client_order_id: `demo-${id}`, broker_order_id: status === "filled" ? "paper-7781" : null, proposal_id: null,
    status, approval_status: approval, draft_hash: `d${id}`, created_ts: ago(age),
    draft_json: {
      symbol: ticker, side, entry: String(entry), stop: stop === null ? null : String(stop),
      take_profit: target === null ? null : String(target), quantity: String(qty), notional: String(round(entry * qty)),
      risk_amount: stop === null ? null : String(round((entry - stop) * qty)),
      risk_reward: stop === null || target === null ? null : String(round((target - entry) / (entry - stop))),
    },
    events: orderEvents(id, status === "pending_approval"),
  }
}

/** Every order, newest first, with what was decided during this visit. */
export function orders(): Order[] {
  return [
    order(302, "AVGO", "buy", 12, 214.5, 203.2, 238, "pending_approval", "pending", 42 * MIN),
    order(301, "GOOGL", "buy", 20, 197.2, 189, 214, "pending_approval", "pending", 3 * HOUR),
    order(300, "MSFT", "buy", 18, 412, 398, 455, "filled", "auto", 34 * DAY),
    order(299, "XOM", "sell", 40, 121.4, null, null, "expired", "expired", 6 * DAY),
  ].map((row) => ({ ...row, ...state.orders.get(row.id) }))
}

/** A finished trade of the past; `days` is how long ago it was closed. */
const past = (
  ticker: string, entry: number, exit: number, qty: number, days: number,
  reason: Trade["exit_reason"], agent: string,
) => ({ ticker, entry, exit, qty, days, reason, agent })

const CLOSED = [
  past("AVGO", 186.4, 214.8, 24, 32, "tp", "technical_analyst"),
  past("COST", 902, 948.5, 5, 41, "tp", "fundamental_analyst"),
  past("GOOGL", 188.2, 181.4, 22, 18, "sl", "sentiment_analyst"),
  past("META", 578, 596.4, 8, 12, "pm_sell", "portfolio_manager"),
  past("AMD", 149.8, 158.2, 30, 27, "tp", "technical_analyst"),
  past("XOM", 108.6, 115.4, 55, 39, "tp", "market_analyst"),
  past("JPM", 239.5, 235.1, 20, 22, "sl", "market_analyst"),
  past("NVDA", 118.2, 132.4, 40, 15, "pm_sell", "technical_analyst"),
  past("UNH", 545, 526.8, 9, 31, "sl", "fundamental_analyst"),
  past("MSFT", 398.4, 418.2, 14, 44, "tp", "portfolio_manager"),
]

/** How long every finished demo trade lasted, in days. */
const HELD_DAYS = 9
/** The gain of a finished trade, and that gain measured in times the risk taken. */
const result = (t: (typeof CLOSED)[number]) => ({
  pnl: round((t.exit - t.entry) * t.qty),
  multiple: round((t.exit - t.entry) / (t.entry * 0.045), 2),
})

/** Open and finished trades. */
function trades(): Trade[] {
  const closed = CLOSED.map((t, i): Trade => ({
    id: 201 + i, ticker: t.ticker, entry_order_id: 900 + i, entry_price: t.entry, exit_price: t.exit, qty: t.qty,
    exit_reason: t.reason, opened_ts: ago((t.days + HELD_DAYS) * DAY), closed_ts: ago(t.days * DAY),
    pnl: result(t).pnl, r_multiple: result(t).multiple, duration_s: (HELD_DAYS * DAY) / 1000, proposed_by: t.agent,
    stop_price: null, target_price: null, qty_remaining: null,
  }))
  const open = LEDGER.map((p): Trade => ({
    id: p.tradeId, ticker: p.ticker, entry_order_id: 800 + p.tradeId, entry_price: p.avg, exit_price: null, qty: p.qty,
    exit_reason: null, opened_ts: ago(p.days * DAY), closed_ts: null, pnl: null, r_multiple: null, duration_s: null,
    proposed_by: p.agent, stop_price: p.stop, target_price: p.target, qty_remaining: p.qty,
  }))
  return [...open, ...closed]
}

/** Finished trades as the Portfolio page lists them, newest first. */
export function closedTrades(): ClosedTrade[] {
  return CLOSED.map((t, i): ClosedTrade => ({
    id: 201 + i, ticker: t.ticker, closed_ts: ago(t.days * DAY), proposed_by: t.agent, entry_price: t.entry,
    exit_price: t.exit, exit_reason: t.reason, pnl: result(t).pnl, multiple_of_initial_risk: result(t).multiple,
    days: HELD_DAYS,
  })).sort((a, b) => b.closed_ts.localeCompare(a.closed_ts))
}

export const orderReads = {
  orders: (q) => orders()
    .filter((o) => (!q.status || o.status === q.status || o.approval_status === q.status) && (!q.ticker || o.ticker === q.ticker))
    .slice(0, Number(q.limit ?? 50)),
  order: (q) => {
    const found = orders().find((o) => o.id === Number(q.id || q.order_id))
    if (!found) throw new NotFound("Order not found")
    return found
  },
  broker_orders: (q) => orders()
    .filter((o) => q.status !== "open" || o.status === "pending_approval")
    .map((o) => ({
      id: o.client_order_id, parent_id: null, client_order_id: o.client_order_id, symbol: o.ticker, side: o.side,
      order_type: o.order_type, status: o.status, qty: o.qty, filled_qty: o.status === "filled" ? o.qty : 0,
      limit_price: o.limit_price, stop_price: null, avg_fill_price: o.status === "filled" ? o.limit_price : null,
      submitted_at: o.created_ts, filled_at: o.status === "filled" ? o.created_ts : null, ours: true,
    })),
  trades: (q) => trades()
    .filter((t) => (!q.ticker || t.ticker === q.ticker) && (!q.status || (q.status === "closed") === (t.closed_ts !== null)))
    .slice(0, Number(q.limit ?? 50)),
  closed_trades: (q) => {
    const found = closedTrades().filter((t) =>
      (!q.ticker || t.ticker === q.ticker) &&
      (!q.exit_reason || t.exit_reason === q.exit_reason) &&
      (!q.closed_from || t.closed_ts.slice(0, 10) >= q.closed_from) &&
      (!q.closed_to || t.closed_ts.slice(0, 10) <= q.closed_to) &&
      (!q.result || (q.result === "win" ? Number(t.pnl) > 0 : Number(t.pnl) < 0)))
    return { found: found.length, trades: found.slice(0, Number(q.limit ?? 12)) }
  },
  trade_reviews: (q) => {
    const id = Number(q.trade_id)
    const trade = closedTrades().find((t) => t.id === id)
    if (!trade) throw new NotFound("Closed trade not found")
    const { id: _id, proposed_by: _proposedBy, ...facts } = trade
    return {
      ...facts,
      trade_id: id,
      opened_ts: trades().find((t) => t.id === id)?.opened_ts ?? trade.closed_ts,
      agent_reason: "Trend intact above the 50-day average",
      portfolio_manager_reason: "Within limits, sized small",
      agent_review_expected: true,
      reviews: [
        {
          author: `ticker:${trade.ticker}`, version: 1, ts: trade.closed_ts, decision_quality: "good",
          reasoning: "Trend and levels agreed with the data of that day, and the thesis named the main risk.",
          lesson: Number(trade.pnl) > 0 ? "Let the trailing stop work instead of selling early." : "With a competitor reporting within three days, wait for its results.",
        },
        ...state.reviews.filter((r) => r.trade_id === id).map(({ trade_id: _tradeId, ...review }) => review),
      ],
    }
  },
} satisfies DemoReads
