/** The invented research on each company: dossiers, proposals and the map of an analysis. */
import type { ReadAnswer } from "../client.ts"
import { ago, ahead, companyOf, DAY, HOUR, HUMAN, MIN, NotFound, round, type DemoReads, textOf } from "./base.ts"
import { priceOf } from "./market.ts"
import { cycles } from "./office.ts"
import { CASH, equity, LEDGER } from "./portfolio.ts"
import { state } from "./state.ts"

type Dossier = ReadAnswer<"dossier">
type Proposal = ReadAnswer<"proposals">[number]

const DOSSIERS = ["NVDA", "MSFT", "AMD", "AAPL", "AVGO", "GOOGL", "JPM"]

/** True while nobody has decided on the proposal for this ticker. */
const startsPending = (ticker: string) => ticker === "AVGO" || ticker === "GOOGL"

/** The Portfolio Manager's proposals, with what was decided during this visit. */
export function proposals(): Proposal[] {
  return DOSSIERS.map((ticker, i): Proposal => {
    const id = 501 + i
    const pending = startsPending(ticker)
    return {
      id, ticker, agent: "portfolio_manager", cycle_id: 2, direction: "buy", conviction: 0.68, sizing_fraction: 0.08,
      risk_reward: 1.9, proposed_entry: round(priceOf(ticker)), submitted_ts: ago(45 * MIN),
      reason: "The trend is intact and the stop is close.",
      status: pending ? "pending" : "accepted",
      decided_ts: pending ? null : ago(12 * MIN),
      decided_by: pending ? null : HUMAN,
      decision_reason: pending ? null : "I approve: risk is within limits.",
      ...state.proposals.get(id),
    }
  })
}

/** Everything known about one company. */
function dossier(ticker: string): Dossier {
  if (!DOSSIERS.includes(ticker)) throw new NotFound("Dossier not found")
  const company = companyOf(ticker)
  const price = priceOf(ticker)
  const held = LEDGER.find((p) => p.ticker === ticker)
  const proposal = proposals()[DOSSIERS.indexOf(ticker)]
  /** Who wrote a part of the dossier and how long ago. */
  const written = (author: string, age: number) => ({
    author, ts: ago(age), reference_date: ago(0), confidence: 0.7, status: "active",
  })
  /** The page of one analyst. */
  const desk = (agent: string, section: string, age: number, confidence: number, text: string) => ({
    agent, section, text, ts: ago(age), reference_date: ago(0), confidence, status: "active" as const,
  })
  return {
    ticker,
    version: 3,
    updated_ts: ago(18 * MIN),
    updated_by: "portfolio_manager",
    status: held ? "monitoring" : ticker === "AVGO" ? "proposed" : "analyzing",
    identity: {
      name: company.name, sector: company.sector, industry: company.industry, market_cap: null, currency: null,
      current_price: price, as_of: ago(10 * MIN),
    },
    portfolio: {
      invested: !!held,
      qty: held?.qty ?? null,
      position_weight: held ? round((held.qty * price) / equity(), 4) : null,
      avg_entry_price: held?.avg ?? null,
      unrealized_pnl: held ? round((price - held.avg) * held.qty) : null,
      sector_exposure: null,
      cash_fraction: round(CASH / equity(), 4),
    },
    desks: [
      desk("market_analyst", "Catalysts", 40 * MIN, 0.7, "No relevant macro event in the next 48 hours; the sector follows the semiconductor cycle."),
      desk("sentiment_analyst", "Positioning", 38 * MIN, 0.6, "Sentiment improving, analyst positioning slightly up."),
      desk("technical_analyst", "Setup", 30 * MIN, 0.75, `Uptrend; support at ${round(price * 0.94)}, resistance at ${round(price * 1.06)}.`),
      desk("fundamental_analyst", "Fundamentals", 26 * MIN, 0.72, "Double-digit revenue growth, stable margins, no surprises expected from earnings."),
      desk("risk_analyst", "Risk", 20 * MIN, 0.8, "Risk per trade within 1%; technology sector above the attention threshold."),
    ],
    thesis: {
      ...written("portfolio_manager", 16 * MIN),
      direction: "buy",
      conviction: 0.68,
      pro: ["Uptrend confirmed on the hourly timeframe", "Stable margins and upward earnings revision"],
      contro: ["Sector exposure already high", "Volatility above portfolio average"],
      time_horizon: "2–4 weeks",
      catalysts: [{ text: "Earnings release", date: ahead(12 * DAY).slice(0, 10) }],
      next_check_date: ahead(DAY).slice(0, 10),
    },
    proposal: {
      ...written("portfolio_manager", 45 * MIN),
      id: proposal.id,
      status: proposal.status,
      submitted_ts: proposal.submitted_ts,
      k_entry: 0.25,
      k_stop: 1.5,
      k_tp: 2.5,
      entry_price: round(price),
      stop_price: round(price * 0.94),
      target_price: round(price * 1.1),
      sizing_fraction: 0.08,
      risk_reward: 1.9,
    },
    risk: {
      ...written("risk_analyst", 20 * MIN),
      verdict: "approved",
      rationale: "Risk per trade at 0.9%, position under 10%, R:R at 1.9.",
      guardrails: [
        { rule: "Risk per trade ≤ 1%", ok: true, detail: "0.9%" },
        { rule: "Position ≤ 10% of equity", ok: true, detail: "8.0%" },
        { rule: "Sector ≤ 30%", ok: false, detail: "Technology at 41%" },
        { rule: "R:R ≥ 1.5", ok: true, detail: "1.9" },
      ],
    },
    decisions: [
      { ...written("portfolio_manager", 16 * MIN), actor: "portfolio_manager", action: "accept", reason: "Clean setup on support with R:R at 1.9.", cycle_id: 2 },
      { ...written("risk_analyst", 20 * MIN), actor: "risk_analyst", action: "accept", reason: "Risk within limits, with a caveat on the sector.", cycle_id: 2 },
    ],
    lessons: [{ ts: ago(8 * DAY), text: "Entries on the second pullback held up better than the breakout.", exit_reason: "take_profit" }],
    notes: [
      { ...written(HUMAN, 26 * HOUR), id: "note-1", text: "Watch out for export limits: an announcement would change the thesis more than any earnings number." },
    ],
    stale_count: ticker === "AAPL" ? 1 : 0,
  }
}

/** The map of a demo analysis: the desk asks four analysts, then the Portfolio Manager decides. */
function analysisMap(id: number): ReadAnswer<"analysis_map"> {
  const cycle = cycles().find((c) => c.id === id)
  if (!cycle) throw new NotFound("Analysis not found")
  const { ticker, status, outcome, opened_ts, closed_ts } = cycle
  const desk = `ticker:${ticker}`
  const used = {
    technical_analyst: ["ohlcv", "indicators"],
    fundamental_analyst: ["financials", "ratios"],
    sentiment_analyst: ["news_by_ticker"],
    risk_analyst: ["portfolio_risk"],
  }
  const closed = closed_ts !== null
  return {
    id, ticker, status, outcome, opened_ts, closed_ts,
    links: [
      ...Object.keys(used).flatMap((a) => [{ from: desk, to: a, messages: 1 }, { from: a, to: desk, messages: 1 }]),
      ...(closed ? [{ from: desk, to: "portfolio_manager", messages: 1 }] : []),
    ],
    tools: Object.entries(used).flatMap(([agent, tools]) => tools.map((tool) => ({ agent, tool, calls: 1, errors: 0 }))),
    proposal: closed ? { id: 1, agent: desk, status: "accepted", direction: "buy", conviction: 0.7, reason: "The analysts agree on a small entry", decided_by: "portfolio_manager", decision_reason: "Within limits, sized small" } : null,
    order: closed ? { id: 12, side: "buy", status: "filled", approval_status: "approved" } : null,
    stopped_because: null,
  }
}

/** The working notes of the agents on one ticker. */
function tickerState(ticker: string): ReadAnswer<"ticker_state"> {
  const price = priceOf(ticker)
  const draft = {
    entry: round(price), stop: round(price * 0.94), take_profit: round(price * 1.1), quantity: 10,
    risk_reward: 1.9, risk_amount: round(price * 0.06 * 10), notional: round(price * 10),
  }
  return {
    analyses: {
      market_analyst: `The ${companyOf(ticker).sector} sector is supported by institutional flows; no macro catalyst in the next 48 hours.`,
      sentiment_analyst: "Positive but not euphoric sentiment: analyst positioning slightly up.",
      technical_analyst: `Uptrend above the averages; support at ${round(price * 0.96)}, resistance at ${round(price * 1.04)}.`,
      fundamental_analyst: "Double-digit revenue growth, stable margins. No surprises expected from earnings.",
      risk_analyst: "Volatility within norm; open risk stays under the 1% capital limit.",
    },
    suggestions: { technical_analyst: { direction: "buy", conviction: 0.68 }, risk_analyst: { direction: "buy", conviction: 0.55 } },
    coefficients: { k_entry: 0.25, k_stop: 1.5, k_tp: 2.5 },
    draft: {
      symbol: ticker, side: "buy", ...draft, atr: null, draft_hash: `d-${ticker}`,
      text: {
        symbol: ticker, side: "buy", entry: String(draft.entry), stop: String(draft.stop),
        take_profit: String(draft.take_profit), quantity: String(draft.quantity), risk_reward: String(draft.risk_reward),
        risk_amount: String(draft.risk_amount), notional: String(draft.notional),
      },
    },
    decision: { action: "defer", reason: "Waiting for the hourly bar close before opening a position.", decided_ts: ago(4 * HOUR), status: "deferred" },
  }
}

export const dossierReads = {
  proposals: (q) => proposals()
    .filter((p) => (!q.status || p.status === q.status) && (!q.ticker || p.ticker === q.ticker))
    .slice(0, Number(q.limit ?? 50)),
  dossiers: () => DOSSIERS.map((ticker) => {
    const d = dossier(ticker)
    return {
      ticker, status: d.status, direction: d.thesis?.direction ?? null, conviction: d.thesis?.conviction ?? null,
      proposal_status: d.proposal?.status ?? null, updated_ts: d.updated_ts, stale_count: d.stale_count,
      invested: d.portfolio.invested,
    }
  }),
  dossier: (q) => dossier(textOf(q.ticker).toUpperCase()),
  dossier_version: (q) => {
    const { identity: _identity, portfolio: _portfolio, stale_count: _stale, thesis, proposal, risk, ...d } =
      dossier(textOf(q.ticker).toUpperCase())
    return { ...d, version: Number(q.version), thesis: thesis ?? undefined, proposal: proposal ?? undefined, risk: risk ?? undefined }
  },
  dossier_history: () => [
    { version: 3, ts: ago(18 * MIN), author: "portfolio_manager", sections_changed: ["thesis", "proposal"] },
    { version: 2, ts: ago(6 * HOUR), author: "technical_analyst", sections_changed: ["desks"] },
    { version: 1, ts: ago(2 * DAY), author: "portfolio_manager", sections_changed: ["identity"] },
  ],
  ticker_state: (q) => tickerState(textOf(q.ticker, "NVDA").toUpperCase()),
  analysis_map: (q) => analysisMap(Number(q.id)),
} satisfies DemoReads
