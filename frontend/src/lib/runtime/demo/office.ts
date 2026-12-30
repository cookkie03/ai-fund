/** The invented agents at work: their chats, analyses, tool calls and queued tasks. */
import type { ReadAnswer } from "../client.ts"
import { ago, ahead, DAY, hash, HOUR, HUMAN, iso, MIN, NotFound, NOW, type DemoReads, textOf } from "./base.ts"
import { LEDGER } from "./portfolio.ts"
import { state } from "./state.ts"

type Agent = ReadAnswer<"agents">[number]
type Cycle = ReadAnswer<"cycle">
type Message = ReadAnswer<"chat">[number]

export const CORE_AGENTS = [
  { name: "portfolio_manager", role: "Portfolio Manager", status: "working", task: { cycle_id: 2, ticker: "NVDA" }, age: 2 * MIN, tokens_in: 412_300, tokens_out: 38_900, cost: 1.84, calls: 41 },
  { name: "market_analyst", role: "Market Analyst", status: "waiting", task: { theme: "Task queued at 16:30" }, age: 38 * MIN, tokens_in: 120_800, tokens_out: 9_700, cost: 0.41, calls: 18 },
  { name: "sentiment_analyst", role: "Sentiment Analyst", status: "idle", task: null, age: 3 * HOUR, tokens_in: 64_200, tokens_out: 5_100, cost: 0.19, calls: 9 },
  { name: "technical_analyst", role: "Technical Analyst", status: "working", task: { cycle_id: 3, ticker: "AMD" }, age: 25_000, tokens_in: 268_100, tokens_out: 21_400, cost: 0.96, calls: 57 },
  { name: "fundamental_analyst", role: "Fundamental Analyst", status: "idle", task: null, age: 26 * HOUR, tokens_in: 0, tokens_out: 0, cost: 0, calls: 0 },
  { name: "risk_analyst", role: "Risk Analyst", status: "waiting", task: { cycle_id: 2, ticker: "NVDA" }, age: 11 * MIN, tokens_in: 88_000, tokens_out: 6_300, cost: 0.27, calls: 12 },
] as const

/** The core agents, then one agent for each ticker being followed closely. */
function agents(): Agent[] {
  const core = CORE_AGENTS.map((a): Agent => ({
    name: a.name, kind: "core", ticker: null, supervisor: null, role: a.role, model: "demo-model", status: a.status,
    current_task: a.task, last_activity_ts: ago(a.age), today_tokens_in: a.tokens_in, today_tokens_out: a.tokens_out,
    today_tokens: a.tokens_in + a.tokens_out, today_cost: a.cost,
  }))
  const tickers = ["NVDA", "AMD", "MSFT", "AVGO"].map((ticker, i): Agent => ({
    name: `ticker:${ticker}`, kind: "ticker", ticker, supervisor: "portfolio_manager", role: "Ticker agent",
    model: "demo-model", status: i === 0 ? "working" : i === 1 ? "waiting" : "idle",
    current_task: i === 0 ? { cycle_id: 2, ticker } : null, last_activity_ts: ago((i + 1) * 7 * MIN),
    today_tokens_in: 52_000 - i * 9_000, today_tokens_out: 4_100, today_tokens: 56_100 - i * 9_000, today_cost: 0.18,
  }))
  return [...core, ...tickers]
}

const CHAT: Record<string, { author: string; text: string; age: number }[]> = {
  NVDA: [
    { author: "portfolio_manager", text: "NVDA has surpassed the period high with double the volume vs the 20-session average. Technical: how tight is the stop?", age: 52 * MIN },
    { author: "technical_analyst", text: "The 132 support has held for nine sessions. Hourly ATR is 2.4: a stop at 132.0 leaves 3.2 ATR of room. R:R at target 158 is 1.9.", age: 44 * MIN },
    { author: "risk_analyst", text: "Risk per trade 0.9%: within the 1% limit. Technology sector at 41%: above the attention threshold, but the gate stays under 30% on the single position.", age: 31 * MIN },
    { author: HUMAN, text: "OK on the setup, but no more than 65 shares: I don't want to exceed 10% of the portfolio on a single stock.", age: 18 * MIN },
    { author: "portfolio_manager", text: "Acknowledged: 65 shares, limit entry 141.0, stop 132.0, target 158.0. Draft sent to the Risk Gate.", age: 9 * MIN },
  ],
  AMD: [
    { author: "portfolio_manager", text: "AMD has pulled back to the 146 support. Worth adding or waiting for the bar close?", age: 3 * HOUR },
    { author: "technical_analyst", text: "RSI 14 at 38, not yet oversold. I'd wait for the hourly close below 145.5 for the second entry.", age: 2.5 * HOUR },
  ],
  cockpit: [
    { author: HUMAN, text: "What do you have queued for today?", age: 5 * HOUR },
    { author: "portfolio_manager", text: "Two proposals awaiting decision (AVGO, GOOGL), the NVDA cycle in progress and the data refresh at 15:30.", age: 4.8 * HOUR },
  ],
  MSFT: [
    { author: "market_analyst", text: "Earnings in six sessions: embargo on new entries two trading days before. No action today.", age: 7 * HOUR },
  ],
}

/** The number of the chat of an agent about a topic. */
const chatId = (agent: string, topic: string) => hash(`${agent}|${topic}`) % 10_000

/** The messages of one chat, oldest first. */
function chat(agent: string, topic: string): Message[] {
  const id = chatId(agent, topic)
  return (CHAT[topic] ?? []).map((m, i): Message => ({
    id: id * 100 + i, chat_id: id, author: m.author, ts: ago(m.age), text: m.text, kind: "original",
    cycle_id: topic === "NVDA" || topic === "AMD" ? 2 : null,
  }))
}

/** One analysis of a ticker; `closed` is null while it is open. */
const cycle = (
  id: number, ticker: string, age: number, closed: number | null, messages: number, calls: number,
): Cycle => ({
  id, ticker, status: closed === null ? "open" : "closed", opened_ts: ago(age),
  closed_ts: closed === null ? null : ago(closed), outcome: closed === null ? null : "accepted",
  budget_used: { messages, calls }, messages: chat("portfolio_manager", ticker),
})

/** Every analysis of the demo. */
export const cycles = (): Cycle[] => [
  cycle(2, "NVDA", 52 * MIN, null, 5, 41),
  cycle(3, "AMD", 3 * HOUR, null, 2, 12),
  cycle(1, "MSFT", 34 * DAY, 34 * DAY - 40 * MIN, 9, 63),
]

/** One queued thing that is going to happen on the timeline. */
function planned(
  id: string, ms: number, type: ReadAnswer<"timeline">["planned"][number]["type"], ticker: string | null,
  agent: string | null, source: string, reason: string,
): ReadAnswer<"timeline">["planned"][number] {
  return { id, ts: ahead(ms), type, ticker, agent, source, reason, attempts: 0 }
}

/** One thing that already happened on the timeline. */
function happened(
  id: number, age: number, type: string, ticker: string | null,
  more: Partial<ReadAnswer<"timeline">["past"][number]> = {},
): ReadAnswer<"timeline">["past"][number] {
  return {
    id, ts: ago(age), type, ticker, actor: "system", agent: "system", source: null, reason: null, status: null,
    halted: null, order_id: null, side: null, cycle_id: null, ...more,
  }
}

/** What is planned, what happened and what the alerts watch, for everything or one ticker or agent. */
function timeline(ticker?: string, agent?: string): ReadAnswer<"timeline"> {
  /** Keeps the rows of the chosen ticker and agent. */
  const mine = <T extends { ticker: string | null; agent: string | null }>(rows: T[]) =>
    rows.filter((r) => (!ticker || r.ticker === ticker) && (!agent || r.agent === agent))
  const held = LEDGER.map((p) => p.ticker).sort()
  const armed: ReadAnswer<"timeline">["armed"] = [
    { kind: "price", tickers: [...new Set([...held, ...state.watchlist.map((w) => w.ticker)])].sort(), settings: { enabled: true, atr_k: 2, volume_multiplier: 2, volume_sessions: 20, level_distance_d: 0.5, gap_g: 1, cooldown_hours: 3 } },
    { kind: "earnings", tickers: held, settings: { enabled: true, window_days: 3 } },
    { kind: "calendar", tickers: [], settings: { enabled: true, countries: "United States", importance_min: "high", keywords: "CPI, FOMC, Payrolls, GDP", lead_minutes: 30 } },
    { kind: "market", tickers: [], settings: { enabled: true, thresholds: { SPY: 0.02, TLT: 0.015 } } },
  ]
  return {
    now: iso(NOW),
    planned: mine([
      planned("task:12", 25 * MIN, "task", "AMD", "portfolio_manager", "agent", "Check the hourly close against support"),
      planned("task:13", 90 * MIN, "task", "MACRO", "market_analyst", "alert_calendar", "Macro event in two hours: US CPI (month over month)"),
      planned("calendar:1", 2 * HOUR, "macro", null, null, "demo", "US CPI (month over month)"),
      planned("task:14", 20 * HOUR, "task", "NVDA", "portfolio_manager", "manual", "Re-read the thesis after the CPI release"),
      planned("calendar:2", 2 * DAY, "earnings", "COST", null, "demo", "Costco Wholesale earnings"),
    ]),
    past: mine([
      happened(98, 12 * MIN, "task.delivered", "NVDA", { source: "alert_price", agent: "portfolio_manager", reason: "Price alert on NVDA: move 4.20 >= 2·ATR" }),
      happened(95, 38 * MIN, "order.created", "NVDA", { order_id: 41, side: "buy" }),
      happened(94, 39 * MIN, "proposal.decided", "NVDA", { actor: "portfolio_manager", status: "accepted" }),
      happened(90, 3 * HOUR, "cycle.closed", "MSFT", { cycle_id: 1, status: "deferred" }),
      happened(82, 26 * HOUR, "trade.closed", "XOM", { status: "tp" }),
      happened(80, 27 * HOUR, "runtime.started", null),
    ]),
    armed: agent ? [] : armed.filter((r) => !ticker || r.tickers.includes(ticker)),
  }
}

/** The tools an agent used lately, newest first. */
function toolCalls(agent: string, limit: number): ReadAnswer<"tool_calls"> {
  const calls = [
    { tool: "get_bars", params: { ticker: "AMD", timeframe: "1h", limit: 120 }, result: { ticker: "AMD", bars: 120 }, error: null, duration_ms: 1_420 },
    { tool: "get_indicators", params: { ticker: "NVDA", names: ["ema20", "rsi14", "atr14"] }, result: { ticker: "NVDA", indicators: 3 }, error: null, duration_ms: 212 },
    { tool: "get_news", params: { ticker: "NVDA", since: "24h", limit: 10 }, result: null, error: "News provider: timeout after 10 s (retry 2/2)", duration_ms: 10_012 },
    { tool: "read_state", params: { ticker: "AMD" }, result: { analyses: { technical_analyst: "Bounce on support, weak signal." }, decision: null }, error: null, duration_ms: 46 },
    { tool: "upsert_annotation", params: { ticker: "AMD", drawing: { type: "horizontal_line", price: 137.2 } }, result: { ok: true, id: "ta-88" }, error: null, duration_ms: 31 },
  ]
  return calls.slice(0, limit).map((call, i) => ({
    ...call, id: 900 + i, ts: ago((i + 1) * 6 * MIN), agent, chat_id: null, topic: call.params.ticker, cycle_id: 2,
    success: call.error === null, compacted: false,
  }))
}

export const officeReads = {
  agents,
  chat: (q) => chat(textOf(q.agent, "portfolio_manager"), textOf(q.topic, "cockpit")).slice(-Number(q.limit ?? 50)),
  chat_topics: (q) => Object.keys(CHAT).map((topic) => {
    const agent = textOf(q.agent, "portfolio_manager")
    const messages = chat(agent, topic)
    const last = messages[messages.length - 1]
    return {
      id: chatId(agent, topic),
      topic,
      title: topic === "cockpit" ? "With you" : topic,
      ticker: /^[A-Z]{2,5}$/.test(topic) ? topic : null,
      cycle_id: topic === "NVDA" || topic === "AMD" ? 2 : null,
      message_count: messages.length,
      last_activity_ts: last.ts,
      last_message: { id: last.id, author: last.author, text: last.text, ts: last.ts },
    }
  }),
  cycles: (q) => cycles()
    .filter((c) => (!q.ticker || c.ticker === q.ticker) && (!q.status || c.status === q.status))
    .slice(0, Number(q.limit ?? 50)),
  cycle: (q) => {
    const found = cycles().find((c) => c.id === Number(q.id || q.cycle_id))
    if (!found) throw new NotFound("Cycle not found")
    return found
  },
  tool_calls: (q) => toolCalls(textOf(q.agent, "technical_analyst"), Number(q.limit ?? 100)),
  usage: (q) => CORE_AGENTS
    .filter((a) => !q.agent || a.name === q.agent)
    .map((a) => ({ agent: a.name, tokens_in: a.tokens_in, tokens_out: a.tokens_out, cost: a.cost, calls: a.calls })),
  timeline: (q) => timeline(textOf(q.ticker), textOf(q.agent)),
  scheduled_tasks: (q) => [
    { id: 1, agent: "portfolio_manager", chat: "NVDA", when_ts: ago(12 * MIN), source: "alert_price", reason: "Price alert on NVDA: move 4.20 >= 2·ATR", status: "delivered" as const, data: { ticker: "NVDA", conditions: ["move"] } },
    { id: 2, agent: "portfolio_manager", chat: "MSFT", when_ts: ago(3 * HOUR), source: "alert_earnings", reason: "Earnings in 2 trading days", status: "delivered" as const, data: { ticker: "MSFT" } },
    { id: 3, agent: "portfolio_manager", chat: "Macro", when_ts: ahead(HOUR), source: "alert_calendar", reason: "Macro event 'US CPI (month over month)' in 30 minutes", status: "pending" as const, data: { event_name: "US CPI" } },
  ]
    .filter((t) => !q.status || t.status === q.status)
    .slice(0, Number(q.limit ?? 50))
    .map((t) => ({ ...t, attempts: 0, next_attempt_ts: null, merged_into: null })),
  inbox: () => [
    { id: 3, ts: ago(26 * MIN), kind: "alert", text: "NVDA moved 2.1 ATR above the previous close: the PM opened a cycle.", read: false },
    { id: 2, ts: ago(2 * HOUR), kind: "order", text: "Order 302 (AVGO) waits for your approval.", read: false },
    { id: 1, ts: ago(6 * HOUR), kind: "job", text: "Daily data refresh completed: 14 tickers, 0 errors.", read: true },
  ].map((item) => ({ ...item, read: item.read || state.inboxRead.has(item.id) })),
} satisfies DemoReads
