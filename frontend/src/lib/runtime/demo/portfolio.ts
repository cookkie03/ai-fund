/** The invented account: positions, value over time and performance. */
import type { ReadAnswer } from "../client.ts"
import { ago, companyOf, DAY, HOUR, iso, NOW, rng, round, type DemoReads, textOf } from "./base.ts"
import { priceOf } from "./market.ts"
import { state } from "./state.ts"

export const LEDGER = [
  { ticker: "NVDA", qty: 65, avg: 128.4, stop: 132, target: 158, agent: "technical_analyst", days: 21, tradeId: 101 },
  { ticker: "MSFT", qty: 18, avg: 412.0, stop: 398, target: 455, agent: "portfolio_manager", days: 34, tradeId: 102 },
  { ticker: "AMD", qty: 45, avg: 152.0, stop: 141, target: 172, agent: "technical_analyst", days: 9, tradeId: 103 },
  { ticker: "AAPL", qty: 30, avg: 236.72, stop: 224, target: 255, agent: "market_analyst", days: 4, tradeId: 104 },
  { ticker: "LLY", qty: 6, avg: 774.62, stop: 760, target: 860, agent: "fundamental_analyst", days: 9, tradeId: 105 },
  { ticker: "UNH", qty: 10, avg: 518.0, stop: 498, target: 570, agent: "fundamental_analyst", days: 47, tradeId: 106 },
  { ticker: "JPM", qty: 28, avg: 248.0, stop: 241, target: 280, agent: "market_analyst", days: 16, tradeId: 107 },
  { ticker: "XOM", qty: 40, avg: 116.0, stop: 109, target: 126, agent: null, days: 12, tradeId: 108 },
]

export const CASH = 60_840
/** Yesterday's close, so the day change is a plausible small move. */
export const DAY_START_EQUITY = 112_702.3

/** What one position is worth now. */
const valueOf = (p: { ticker: string; qty: number }) => p.qty * priceOf(p.ticker)
/** What one position has gained or lost since it was bought. */
const gainOf = (p: { ticker: string; qty: number; avg: number }) => (priceOf(p.ticker) - p.avg) * p.qty
/** What all the positions are worth. */
const invested = () => LEDGER.reduce((sum, p) => sum + valueOf(p), 0)
/** Cash plus positions. */
export const equity = () => round(CASH + invested())
/** The gain or loss of all the open positions. */
const openPnl = () => LEDGER.reduce((sum, p) => sum + gainOf(p), 0)

/** The open positions with their weight and risk. */
function positions(): ReadAnswer<"positions"> {
  const total = equity()
  return LEDGER.map((p): ReadAnswer<"positions">[number] => {
    const price = priceOf(p.ticker)
    return {
      ticker: p.ticker,
      side: "long",
      qty: p.qty,
      avg_entry_price: p.avg,
      current_price: price,
      market_value: round(valueOf(p)),
      weight: round(valueOf(p) / total, 4),
      unrealized_pnl: round(gainOf(p)),
      unrealized_pnl_fraction: round(price / p.avg - 1, 4),
      stop_price: p.stop,
      target_price: p.target,
      open_risk: round((price - p.stop) * p.qty),
      open_risk_fraction: round(((price - p.stop) * p.qty) / total, 4),
      sector: companyOf(p.ticker).sector,
      opened_ts: ago(p.days * DAY),
      days_held: p.days,
      trade_id: p.tradeId,
      proposed_by: p.agent,
    }
  })
}

/** The value of the account, one point a day for a year. */
function equityHistory(): ReadAnswer<"equity_history"> {
  const random = rng(7)
  const points = 364
  // A gentle random walk, scaled so the last point is today's equity: the curve and the headline number never disagree.
  const walk = [1]
  for (let i = 1; i <= points; i++) walk.push(walk[i - 1] * (1 + (random() - 0.478) * 0.009))
  const scale = equity() / walk[points]
  let peak = 0
  return walk.map((value, i) => {
    peak = Math.max(peak, value)
    return { ts: ago((points - i) * DAY), equity: round(value * scale), cash: CASH, drawdown_fraction: round(value / peak - 1, 4) }
  })
}

export const portfolioReads = {
  portfolio: () => ({
    ts: iso(NOW),
    equity: equity(),
    cash: CASH,
    positions: LEDGER.map((p) => ({
      ticker: p.ticker, qty: p.qty, avg_entry_price: p.avg, current_price: priceOf(p.ticker),
      market_value: round(valueOf(p)), unrealized_pl: round(gainOf(p)),
    })),
  }),
  portfolio_summary: () => ({
    ts: iso(NOW), equity: equity(), cash: CASH, invested: round(invested()), cash_reserve_fraction: round(CASH / equity(), 4),
    day_change: round(equity() - DAY_START_EQUITY), day_change_fraction: round(equity() / DAY_START_EQUITY - 1, 4),
    unrealized_pnl: round(openPnl()), realized_pnl_today: 428.5, positions_count: LEDGER.length, snapshot_age_s: 120,
    halted: state.halted,
  }),
  positions,
  equity_history: equityHistory,
  allocation: () => {
    const total = equity()
    const bySector = new Map<string, number>()
    for (const p of LEDGER) {
      const { sector } = companyOf(p.ticker)
      bySector.set(sector, (bySector.get(sector) ?? 0) + valueOf(p))
    }
    return {
      by_sector: [...bySector].map(([sector, value]) => ({ sector, value: round(value), weight: round(value / total, 4), limit: 0.3 })),
      by_position: LEDGER.map((p) => ({ ticker: p.ticker, value: round(valueOf(p)), weight: round(valueOf(p) / total, 4), limit: 0.1 })),
      cash: { value: CASH, weight: round(CASH / total, 4), min_reserve: 0.05 },
    }
  },
  performance: (q) => ({
    period: textOf(q.period, "1M"), from: ago(30 * DAY), to: iso(NOW), observations: 30,
    return_fraction: 0.0421, realized_pnl: 3_186.4, unrealized_pnl: round(openPnl()), max_drawdown_fraction: -0.0183,
    current_drawdown_fraction: -0.0061, volatility_annualized: 0.148, sharpe: 1.42, sortino: 1.91, win_rate: 0.58,
    profit_factor: 1.74, expectancy: 318.6, expectancy_r: 0.62, trades_closed: 10,
    benchmark: { ticker: "SPY", return_fraction: 0.0274, beta: 0.92, correlation: 0.81 },
    insufficient: [],
  }),
  attribution: () => {
    const total = openPnl()
    /** The share of the open gain that one name is given. */
    const share = (part: number) => ({ pnl: round(total * part), contribution_fraction: part })
    return {
      by_position: LEDGER.map((p) => ({ ticker: p.ticker, pnl: round(gainOf(p)), contribution_fraction: round(gainOf(p) / Math.max(Math.abs(total), 1), 3) })),
      by_sector: [{ sector: "Technology", ...share(0.72) }, { sector: "Health care", ...share(0.18) }, { sector: "Financials", ...share(0.1) }],
      by_agent: [
        { agent: "market_analyst", trades: 3, ...share(0.32) },
        { agent: "sentiment_analyst", trades: 1, ...share(0.08) },
        { agent: "technical_analyst", trades: 4, ...share(0.28) },
        { agent: "fundamental_analyst", trades: 2, ...share(0.12) },
        { agent: "risk_analyst", trades: 2, ...share(0.2) },
      ],
    }
  },
  health: () => ({
    account_label: "DEMO · paper account", runtime_version: "demo", halted: state.halted,
    broker_stream_connected: false, broker_configured: false, next_scheduler_due_ts: iso(NOW + 18 * HOUR),
    db_size_bytes: 0, last_event_id: 0,
  }),
} satisfies DemoReads
