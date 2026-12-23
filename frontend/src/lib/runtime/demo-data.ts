// Synthetic dataset for the public GitHub Pages demo. Every figure here is invented: no broker, no
// model and no Runtime is contacted. The module is imported only when VITE_DEMO is set, so the normal
// build keeps talking to the real Runtime.

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Rounded to five minutes so the demo looks recently updated without changing on every render. */
const NOW = Math.floor(Date.now() / (5 * MIN)) * (5 * MIN);
const iso = (ts: number) => new Date(ts).toISOString();

type Spec = {
  name: string;
  sector: string;
  industry: string;
  price: number;
  cap: number;
  beta: number;
  vol: number;
};

const UNIVERSE: Record<string, Spec> = {
  NVDA: { name: "NVIDIA Corp.", sector: "Technology", industry: "Semiconductors", price: 141.2, cap: 3_460e9, beta: 1.72, vol: 0.028 },
  MSFT: { name: "Microsoft Corp.", sector: "Technology", industry: "Software", price: 421.5, cap: 3_130e9, beta: 0.92, vol: 0.014 },
  AMD: { name: "Advanced Micro Devices", sector: "Technology", industry: "Semiconductors", price: 146.3, cap: 236e9, beta: 1.81, vol: 0.026 },
  AAPL: { name: "Apple Inc.", sector: "Technology", industry: "Consumer hardware", price: 229.0, cap: 3_470e9, beta: 1.12, vol: 0.016 },
  AVGO: { name: "Broadcom Inc.", sector: "Technology", industry: "Semiconductors", price: 218.4, cap: 1_020e9, beta: 1.24, vol: 0.021 },
  LLY: { name: "Eli Lilly & Co.", sector: "Health care", industry: "Pharmaceuticals", price: 812.0, cap: 772e9, beta: 0.41, vol: 0.018 },
  UNH: { name: "UnitedHealth Group", sector: "Health care", industry: "Insurance", price: 531.0, cap: 488e9, beta: 0.63, vol: 0.017 },
  JPM: { name: "JPMorgan Chase & Co.", sector: "Financials", industry: "Banks", price: 262.0, cap: 748e9, beta: 1.08, vol: 0.013 },
  XOM: { name: "Exxon Mobil Corp.", sector: "Energy", industry: "Integrated oil", price: 112.8, cap: 496e9, beta: 0.84, vol: 0.015 },
  COST: { name: "Costco Wholesale", sector: "Consumer staples", industry: "Retail", price: 968.0, cap: 429e9, beta: 0.79, vol: 0.012 },
  GOOGL: { name: "Alphabet Inc.", sector: "Communication", industry: "Internet", price: 196.4, cap: 2_390e9, beta: 1.05, vol: 0.017 },
  META: { name: "Meta Platforms", sector: "Communication", industry: "Internet", price: 604.2, cap: 1_530e9, beta: 1.21, vol: 0.019 },
  SPY: { name: "SPDR S&P 500 ETF", sector: "Index", industry: "ETF", price: 612.4, cap: 0, beta: 1, vol: 0.009 },
};

/** Deterministic PRNG: the demo must look the same on every reload. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const hash = (text: string) => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
};

const round = (n: number, digits = 2) => Number(n.toFixed(digits));

// ---------------------------------------------------------------- market data

const barCache = new Map<string, { time: number; open: number; high: number; low: number; close: number; volume: number }[]>();

function barsFor(ticker: string, timeframe: string | null, limit: number) {
  const tf = timeframe || "1h";
  const key = `${ticker}|${tf}|${limit}`;
  const cached = barCache.get(key);
  if (cached) return cached;

  const spec = UNIVERSE[ticker] ?? { price: 100, vol: 0.02, name: ticker, sector: "Other", industry: "Other", cap: 0, beta: 1 };
  const step = tf === "1d" ? DAY : tf === "1w" ? 7 * DAY : tf === "30m" ? 30 * MIN : tf === "15m" ? 15 * MIN : HOUR;
  const random = rng(hash(key));
  const count = Math.max(2, Math.min(limit, 900));
  // Walk backwards from the current price so the last bar matches the quoted price.
  const closes: number[] = new Array(count);
  closes[count - 1] = spec.price;
  for (let i = count - 2; i >= 0; i--) {
    const drift = ((random() - 0.5) * spec.vol) / Math.sqrt(tf === "1d" ? 8 : 24);
    closes[i] = Math.max(1, closes[i + 1] / (1 + drift));
  }
  const bars = closes.map((close, i) => {
    const open = i === 0 ? close * (1 + (random() - 0.5) * 0.004) : closes[i - 1];
    const spread = Math.abs(close - open) + close * spec.vol * (0.25 + random() * 0.5);
    return {
      time: Math.floor((NOW - (count - 1 - i) * step) / 1000),
      open: round(open),
      high: round(Math.max(open, close) + spread * random() * 0.6),
      low: round(Math.min(open, close) - spread * random() * 0.6),
      close: round(close),
      volume: Math.round((600_000 + random() * 2_400_000) * (1 + (spec.vol - 0.01) * 40)),
    };
  });
  barCache.set(key, bars);
  return bars;
}

const priceOf = (ticker: string) => barsFor(ticker, "1h", 60).at(-1)?.close ?? UNIVERSE[ticker]?.price ?? 100;

function sma(values: number[], period: number) {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    out.push(i >= period - 1 ? round(sum / period) : null);
  }
  return out;
}

function ema(values: number[], period: number) {
  const k = 2 / (period + 1);
  let prev: number | null = null;
  return values.map((v) => {
    prev = prev === null ? v : v * k + prev * (1 - k);
    return round(prev);
  });
}

function rsi(values: number[], period = 14) {
  const out: (number | null)[] = [null];
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const up = Math.max(0, diff);
    const down = Math.max(0, -diff);
    if (i <= period) {
      gain += up / period;
      loss += down / period;
      out.push(i === period ? round(100 - 100 / (1 + gain / Math.max(loss, 1e-9))) : null);
    } else {
      gain = (gain * (period - 1) + up) / period;
      loss = (loss * (period - 1) + down) / period;
      out.push(round(100 - 100 / (1 + gain / Math.max(loss, 1e-9))));
    }
  }
  return out;
}

function atr(bars: { open: number; high: number; low: number; close: number }[], period = 14) {
  const trueRange: number[] = [];
  for (let i = 0; i < bars.length; i++) {
    const prev = bars[i - 1]?.close ?? bars[i].open;
    trueRange.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - prev), Math.abs(bars[i].low - prev)));
  }
  return sufEMA(trueRange, period);
}

function sufEMA(values: number[], period: number) {
  const k = 2 / (period + 1);
  let prev: number | null = null;
  return values.map((v, i) => {
    if (i < period - 1) return null;
    prev = prev === null ? values.slice(0, period).reduce((a, b) => a + b, 0) / period : v * k + prev * (1 - k);
    return round(prev);
  });
}

// ---------------------------------------------------------------- portfolio

const LEDGER = [
  { ticker: "NVDA", qty: 65, avg: 128.4, stop: 132, target: 158, agent: "technical_analyst", days: 21, tradeId: 101 },
  { ticker: "MSFT", qty: 18, avg: 412.0, stop: 398, target: 455, agent: "portfolio_manager", days: 34, tradeId: 102 },
  { ticker: "AMD", qty: 45, avg: 152.0, stop: 141, target: 172, agent: "technical_analyst", days: 9, tradeId: 103 },
  { ticker: "AAPL", qty: 30, avg: 236.72, stop: 224, target: 255, agent: "market_analyst", days: 4, tradeId: 104 },
  { ticker: "LLY", qty: 6, avg: 774.62, stop: 760, target: 860, agent: "fundamental_analyst", days: 9, tradeId: 105 },
  { ticker: "UNH", qty: 10, avg: 518.0, stop: 498, target: 570, agent: "fundamental_analyst", days: 47, tradeId: 106 },
  { ticker: "JPM", qty: 28, avg: 248.0, stop: 241, target: 280, agent: "market_analyst", days: 16, tradeId: 107 },
  { ticker: "XOM", qty: 40, avg: 116.0, stop: 109, target: 126, agent: null, days: 12, tradeId: 108 },
];

const CASH = 60_840;
/** Yesterday's close, so the day change is a plausible small move. */
const DAY_START_EQUITY = 112_702.3;

const invested = () => LEDGER.reduce((sum, p) => sum + p.qty * priceOf(p.ticker), 0);
const equity = () => round(CASH + invested());
const openPnl = () => LEDGER.reduce((sum, p) => sum + (priceOf(p.ticker) - p.avg) * p.qty, 0);

function positions() {
  const total = equity();
  return LEDGER.map((p) => {
    const price = priceOf(p.ticker);
    const value = p.qty * price;
    return {
      ticker: p.ticker,
      side: "long",
      qty: p.qty,
      avg_entry_price: p.avg,
      current_price: price,
      market_value: round(value),
      weight: round(value / total, 4),
      unrealized_pnl: round((price - p.avg) * p.qty),
      unrealized_pnl_fraction: round(price / p.avg - 1, 4),
      stop_price: p.stop,
      target_price: p.target,
      open_risk: round((price - p.stop) * p.qty),
      open_risk_fraction: round(((price - p.stop) * p.qty) / total, 4),
      sector: UNIVERSE[p.ticker]?.sector ?? "Other",
      opened_ts: iso(NOW - p.days * DAY),
      days_held: p.days,
      trade_id: p.tradeId,
      proposed_by: p.agent,
    };
  });
}

function equityHistory() {
  const total = equity();
  const random = rng(7);
  const points = 364;
  // A gentle random walk, normalised so the last point is today's equity: the curve and the
  // headline number never disagree.
  const walk = [1];
  for (let i = 1; i <= points; i++) walk.push(walk[i - 1] * (1 + (random() - 0.478) * 0.009));
  const scale = total / walk[walk.length - 1];
  return walk.map((value, i) => ({ ts: iso(NOW - (points - i) * DAY), equity: round(value * scale), cash: CASH }));
}

const CLOSED = [
  { ticker: "AVGO", entry: 186.4, exit: 214.8, qty: 24, days: 32, reason: "take_profit", agent: "technical_analyst" },
  { ticker: "COST", entry: 902.0, exit: 948.5, qty: 5, days: 41, reason: "take_profit", agent: "fundamental_analyst" },
  { ticker: "GOOGL", entry: 188.2, exit: 181.4, qty: 22, days: 18, reason: "stop_loss", agent: "sentiment_analyst" },
  { ticker: "META", entry: 578.0, exit: 596.4, qty: 8, days: 12, reason: "sale", agent: "portfolio_manager" },
  { ticker: "AMD", entry: 149.8, exit: 158.2, qty: 30, days: 27, reason: "take_profit", agent: "technical_analyst" },
  { ticker: "XOM", entry: 108.6, exit: 115.4, qty: 55, days: 39, reason: "take_profit", agent: "market_analyst" },
  { ticker: "JPM", entry: 239.5, exit: 235.1, qty: 20, days: 22, reason: "stop_loss", agent: "market_analyst" },
  { ticker: "NVDA", entry: 118.2, exit: 132.4, qty: 40, days: 15, reason: "sale", agent: "technical_analyst" },
  { ticker: "UNH", entry: 545.0, exit: 526.8, qty: 9, days: 31, reason: "stop_loss", agent: "fundamental_analyst" },
  { ticker: "MSFT", entry: 398.4, exit: 418.2, qty: 14, days: 44, reason: "take_profit", agent: "portfolio_manager" },
];

function trades() {
  const closed = CLOSED.map((t, i) => ({
    id: 201 + i,
    ticker: t.ticker,
    entry_order_id: 900 + i,
    exit_order_id: 950 + i,
    entry_price: t.entry,
    exit_price: t.exit,
    qty: t.qty,
    exit_reason: t.reason,
    opened_ts: iso(NOW - (t.days + 9) * DAY),
    closed_ts: iso(NOW - t.days * DAY),
    r_multiple: round((t.exit - t.entry) / (t.entry * 0.045), 2),
    duration_s: 9 * DAY / 1000,
    pnl: round((t.exit - t.entry) * t.qty),
    proposed_by: t.agent,
  }));
  const open = LEDGER.map((p) => ({
    id: p.tradeId,
    ticker: p.ticker,
    entry_order_id: 800 + p.tradeId,
    exit_order_id: null,
    entry_price: p.avg,
    exit_price: null,
    qty: p.qty,
    exit_reason: null,
    opened_ts: iso(NOW - p.days * DAY),
    closed_ts: null,
    r_multiple: null,
    duration_s: p.days * DAY / 1000,
    pnl: null,
    proposed_by: p.agent,
  }));
  return [...open, ...closed];
}

const orderEvents = (status: string) => [
  { id: 1, order_id: 0, ts: iso(NOW - 42 * MIN), event: "created", detail: { actor: "portfolio_manager" } },
  { id: 2, order_id: 0, ts: iso(NOW - 40 * MIN), event: "risk_gate_passed", detail: {} },
  ...(status === "pending_approval"
    ? [{ id: 3, order_id: 0, ts: iso(NOW - 38 * MIN), event: "awaiting_approval", detail: { approval: "manual" } }]
    : [{ id: 3, order_id: 0, ts: iso(NOW - 36 * MIN), event: "submitted", detail: { broker: "paper" } }]),
];

function orders() {
  const draft = (ticker: string, side: string, entry: number, stop: number, target: number, qty: number) => ({
    symbol: ticker,
    side,
    entry: round(entry),
    stop: round(stop),
    take_profit: round(target),
    quantity: qty,
    risk_reward: round((target - entry) / Math.max(entry - stop, 0.01)),
    risk_amount: round((entry - stop) * qty),
    notional: round(entry * qty),
  });
  const rows = [
    {
      id: 302, ticker: "AVGO", side: "buy", qty: 12, order_type: "limit", limit_price: 214.5, stop_loss: 203.2, take_profit: 238.0,
      client_order_id: "demo-302", broker_order_id: null, status: "pending_approval", approval_status: "pending",
      draft_hash: "d302", draft_json: draft("AVGO", "buy", 214.5, 203.2, 238.0, 12), rejection_reason: null,
      created_ts: iso(NOW - 42 * MIN), updated_ts: iso(NOW - 38 * MIN), events: orderEvents("pending_approval"),
    },
    {
      id: 301, ticker: "GOOGL", side: "buy", qty: 20, order_type: "limit", limit_price: 197.2, stop_loss: 189.0, take_profit: 214.0,
      client_order_id: "demo-301", broker_order_id: null, status: "pending_approval", approval_status: "pending",
      draft_hash: "d301", draft_json: draft("GOOGL", "buy", 197.2, 189.0, 214.0, 20), rejection_reason: null,
      created_ts: iso(NOW - 3 * HOUR), updated_ts: iso(NOW - 3 * HOUR), events: orderEvents("pending_approval"),
    },
    {
      id: 300, ticker: "MSFT", side: "buy", qty: 18, order_type: "limit", limit_price: 412.0, stop_loss: 398.0, take_profit: 455.0,
      client_order_id: "demo-300", broker_order_id: "paper-7781", status: "filled", approval_status: "auto",
      draft_hash: "d300", draft_json: draft("MSFT", "buy", 412.0, 398.0, 455.0, 18), rejection_reason: null,
      created_ts: iso(NOW - 34 * DAY), updated_ts: iso(NOW - 34 * DAY + 5 * MIN), events: orderEvents("filled"),
    },
    {
      id: 299, ticker: "XOM", side: "sell", qty: 40, order_type: "limit", limit_price: 121.4, stop_loss: null, take_profit: null,
      client_order_id: "demo-299", broker_order_id: null, status: "expired", approval_status: "expired",
      draft_hash: "d299", draft_json: draft("XOM", "sell", 121.4, 121.4, 121.4, 40), rejection_reason: null,
      created_ts: iso(NOW - 6 * DAY), updated_ts: iso(NOW - 5 * DAY), events: orderEvents("expired"),
    },
  ];
  for (const row of rows) Object.assign(row, state.orderStatus.get(row.id) ?? {});
  return rows;
}

const watchlist = ["NVDA", "AMD", "MSFT", "AVGO", "GOOGL", "JPM", "LLY", "COST"].map((ticker, i) => ({
  ticker,
  added_by: i < 4 ? "portfolio_manager" : "luca",
  added_ts: iso(NOW - (3 + i * 2) * DAY),
  note: ticker === "AVGO" ? "Waiting for a pullback to the 50-day." : ticker === "GOOGL" ? "Antitrust ruling due next month." : null,
}));

const inbox = [
  { id: 3, ts: iso(NOW - 26 * MIN), kind: "alert", text: "NVDA moved 2.1 ATR above the previous close: the PM opened a cycle.", read: false },
  { id: 2, ts: iso(NOW - 2 * HOUR), kind: "order", text: "Order 302 (AVGO) waits for your approval.", read: false },
  { id: 1, ts: iso(NOW - 6 * HOUR), kind: "job", text: "Daily data refresh completed: 14 tickers, 0 errors.", read: true },
];

// ---------------------------------------------------------------- agents and chats

const AGENT_ROWS = [
  { name: "portfolio_manager", role: "Portfolio Manager", status: "working", current: { kind: "cycle", id: 2, ticker: "NVDA", label: "Deciding on the NVDA draft" }, ago: 2 * MIN, usage: { tokens_in: 412_300, tokens_out: 38_900, cost: 1.84, calls: 41 } },
  { name: "market_analyst", role: "Market Analyst", status: "waiting", current: { kind: "task", id: 14, ticker: "MSFT", label: "Task queued at 16:30" }, ago: 38 * MIN, usage: { tokens_in: 120_800, tokens_out: 9_700, cost: 0.41, calls: 18 } },
  { name: "sentiment_analyst", role: "Sentiment Analyst", status: "idle", current: null, ago: 3 * 60 * MIN, usage: { tokens_in: 64_200, tokens_out: 5_100, cost: 0.19, calls: 9 } },
  { name: "technical_analyst", role: "Technical Analyst", status: "working", current: { kind: "cycle", id: 3, ticker: "AMD", label: "Re-checking the AMD support" }, ago: 25_000, usage: { tokens_in: 268_100, tokens_out: 21_400, cost: 0.96, calls: 57 } },
  { name: "fundamental_analyst", role: "Fundamental Analyst", status: "idle", current: null, ago: 26 * 60 * MIN, usage: { tokens_in: 0, tokens_out: 0, cost: 0, calls: 0 } },
  { name: "risk_analyst", role: "Risk Analyst", status: "waiting", current: { kind: "cycle", id: 2, ticker: "NVDA", label: "Waiting for the PM draft" }, ago: 11 * MIN, usage: { tokens_in: 88_000, tokens_out: 6_300, cost: 0.27, calls: 12 } },
];

function agentsRead() {
  const core = AGENT_ROWS.map((a) => ({
    name: a.name,
    kind: "core",
    ticker: null,
    supervisor: null,
    role: a.role,
    model: "demo-model",
    status: a.status,
    current: a.current,
    last_activity_ts: iso(NOW - a.ago),
    today: a.usage,
  }));
  const tickers = ["NVDA", "AMD", "MSFT", "AVGO"].map((ticker, i) => ({
    name: `ticker:${ticker}`,
    kind: "ticker",
    ticker,
    supervisor: "portfolio_manager",
    role: "Ticker agent",
    model: "demo-model",
    status: i === 0 ? "working" : i === 1 ? "waiting" : "idle",
    current: i === 0 ? { kind: "cycle", id: 2, ticker, label: "Order draft in progress" } : null,
    last_activity_ts: iso(NOW - (i + 1) * 7 * MIN),
    today: { tokens_in: 52_000 - i * 9_000, tokens_out: 4_100, cost: 0.18, calls: 11 - i * 2 },
  }));
  return [...core, ...tickers];
}

const CHAT: Record<string, { author: string; text: string; ago: number }[]> = {
  NVDA: [
    { author: "portfolio_manager", text: "NVDA has surpassed the period high with double the volume vs the 20-session average. Technical: how tight is the stop?", ago: 52 * MIN },
    { author: "technical_analyst", text: "The 132 support has held for nine sessions. Hourly ATR is 2.4: a stop at 132.0 leaves 3.2 ATR of room. R:R at target 158 is 1.9.", ago: 44 * MIN },
    { author: "risk_analyst", text: "Risk per trade 0.9%: within the 1% limit. Technology sector at 41%: above the attention threshold, but the gate stays under 30% on the single position.", ago: 31 * MIN },
    { author: "luca", text: "OK on the setup, but no more than 65 shares: I don't want to exceed 10% of the portfolio on a single stock.", ago: 18 * MIN },
    { author: "portfolio_manager", text: "Acknowledged: 65 shares, limit entry 141.0, stop 132.0, target 158.0. Draft sent to the Risk Gate.", ago: 9 * MIN },
  ],
  AMD: [
    { author: "portfolio_manager", text: "AMD has pulled back to the 146 support. Worth adding or waiting for the bar close?", ago: 3 * HOUR },
    { author: "technical_analyst", text: "RSI 14 at 38, not yet oversold. I'd wait for the hourly close below 145.5 for the second entry.", ago: 2.5 * HOUR },
  ],
  cockpit: [
    { author: "luca", text: "What do you have queued for today?", ago: 5 * HOUR },
    { author: "portfolio_manager", text: "Two proposals awaiting decision (AVGO, GOOGL), the NVDA cycle in progress and the data refresh at 15:30.", ago: 4.8 * HOUR },
  ],
  MSFT: [
    { author: "market_analyst", text: "Earnings in six sessions: embargo on new entries two trading days before. No action today.", ago: 7 * HOUR },
  ],
};

let chatCounter = 1000;
function chatMessages(agent: string, topic: string) {
  const rows = CHAT[topic] ?? [];
  return rows
    .map((m, i) => ({
      id: ++chatCounter + i,
      chat_id: hash(`${agent}|${topic}`) % 10_000,
      author: m.author,
      ts: iso(NOW - m.ago),
      text: m.text,
      kind: "text",
      cycle_id: topic === "NVDA" || topic === "AMD" ? 2 : null,
    }))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

function chatTopics(agent: string) {
  const topics = Object.keys(CHAT);
  return topics.map((topic) => {
    const messages = chatMessages(agent, topic);
    const last = messages.at(-1);
    return {
      chat_id: hash(`${agent}|${topic}`) % 10_000,
      agent,
      topic,
      title: topic === "cockpit" ? "With you" : topic,
      ticker: /^[A-Z]{2,5}$/.test(topic) ? topic : null,
      cycle_id: topic === "NVDA" || topic === "AMD" ? 2 : null,
      last_message: last ? { author: last.author, text: last.text, ts: last.ts } : null,
      message_count: messages.length,
    };
  });
}

function cycles() {
  return [
    {
      id: 2,
      ticker: "NVDA",
      status: "open",
      opened_ts: iso(NOW - 52 * MIN),
      closed_ts: null,
      outcome: null,
      budget_used: { messages: 5, calls: 41 },
      messages: chatMessages("portfolio_manager", "NVDA"),
    },
    {
      id: 3,
      ticker: "AMD",
      status: "open",
      opened_ts: iso(NOW - 3 * HOUR),
      closed_ts: null,
      outcome: null,
      budget_used: { messages: 2, calls: 12 },
      messages: chatMessages("portfolio_manager", "AMD"),
    },
    {
      id: 1,
      ticker: "MSFT",
      status: "closed",
      opened_ts: iso(NOW - 34 * DAY),
      closed_ts: iso(NOW - 34 * DAY + 40 * MIN),
      outcome: "accepted",
      budget_used: { messages: 9, calls: 63 },
      messages: chatMessages("portfolio_manager", "MSFT"),
    },
  ];
}

/** A closed demo trade with the agent's review, and those written in this visit. */
function tradeReviews(id: number) {
  const t = trades().find((x) => x.id === id && x.closed_ts);
  if (!t) return null;
  const won = (t.pnl ?? 0) > 0;
  return {
    trade_id: id, ticker: t.ticker, opened_ts: t.opened_ts, closed_ts: t.closed_ts, entry_price: t.entry_price, exit_price: t.exit_price, exit_reason: t.exit_reason,
    pnl: t.pnl, multiple_of_initial_risk: t.r_multiple, days: 9,
    agent_reason: "Trend intact above the 50-day average", portfolio_manager_reason: "Within limits, sized small", agent_review_expected: true,
    reviews: [
      { author: `ticker:${t.ticker}`, version: 1, ts: t.closed_ts, decision_quality: "good", reasoning: "Trend and levels agreed with the data of that day, and the thesis named the main risk.", lesson: won ? "Let the trailing stop work instead of selling early." : "With a competitor reporting within three days, wait for its results." },
      ...state.reviews.filter((r) => r.trade_id === id),
    ],
  };
}

/** The map of a demo analysis: the desk asks four analysts, then the Portfolio Manager decides. */
function analysisMap(id: number) {
  const cycle = cycles().find((c) => c.id === id);
  if (!cycle) return null;
  const { ticker, status, outcome, opened_ts, closed_ts } = cycle;
  const desk = `ticker:${ticker}`;
  const used: Record<string, string[]> = {
    technical_analyst: ["ohlcv", "indicators"],
    fundamental_analyst: ["financials", "ratios"],
    sentiment_analyst: ["news_by_ticker"],
    risk_analyst: ["portfolio_risk"],
  };
  const closed = closed_ts !== null;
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
  };
}

function tickerState(ticker: string) {
  const px = priceOf(ticker);
  const spec = UNIVERSE[ticker] ?? UNIVERSE.SPY;
  return {
    ticker,
    analyses: {
      market_analyst: `The ${spec.sector} sector is supported by institutional flows; no macro catalyst in the next 48 hours.`,
      sentiment_analyst: "Positive but not euphoric sentiment: analyst positioning slightly up.",
      technical_analyst: `Uptrend above the averages; support at ${round(px * 0.96)}, resistance at ${round(px * 1.04)}.`,
      fundamental_analyst: "Double-digit revenue growth, stable margins. No surprises expected from earnings.",
      risk_analyst: "Volatility within norm; open risk stays under the 1% capital limit.",
    },
    suggestions: { technical_analyst: { direction: "buy", conviction: 0.68 }, risk_analyst: { direction: "buy", conviction: 0.55 } },
    coefficients: { k_entry: 0.25, k_stop: 1.5, k_tp: 2.5 },
    draft: {
      symbol: ticker,
      side: "buy",
      entry: round(px),
      stop: round(px * 0.94),
      take_profit: round(px * 1.1),
      quantity: 10,
      risk_reward: 1.9,
      risk_amount: round(px * 0.06 * 10),
      notional: round(px * 10),
    },
    decision: { action: "defer", reason: "Waiting for the hourly bar close before opening a position.", decided_ts: iso(NOW - 4 * HOUR), status: "decided" },
  };
}

function toolCalls(agent: string | null, limit: number) {
  const rows = [
    { tool: "get_bars", params: { ticker: "AMD", timeframe: "1h", limit: 120 }, result: { ticker: "AMD", bars: 120 }, status: "ok", duration_ms: 1_420 },
    { tool: "get_indicators", params: { ticker: "NVDA", names: ["ema20", "rsi14", "atr14"] }, result: { ticker: "NVDA", indicators: 3 }, status: "ok", duration_ms: 212 },
    { tool: "get_news", params: { ticker: "NVDA", since: "24h", limit: 10 }, result: null, status: "error", error: "News provider: timeout after 10 s (retry 2/2)", duration_ms: 10_012 },
    { tool: "read_state", params: { ticker: "AMD" }, result: { analyses: { technical_analyst: "Bounce on support, weak signal." }, decision: null }, status: "ok", duration_ms: 46 },
    { tool: "upsert_annotation", params: { ticker: "AMD", drawing: { type: "horizontal_line", price: 137.2 } }, result: { ok: true, id: "ta-88" }, status: "ok", duration_ms: 31 },
  ];
  return rows.slice(0, Math.max(1, Math.min(limit, rows.length))).map((r, i) => ({
    id: 900 + i,
    ts: iso(NOW - (i + 1) * 6 * MIN),
    agent: agent ?? "technical_analyst",
    chat_id: null,
    topic: r.params?.ticker ?? null,
    cycle_id: 2,
    tool: r.tool,
    params: r.params,
    result: r.result,
    status: r.status,
    error: r.error ?? null,
    duration_ms: r.duration_ms,
    compacted: { params: false, result: false, at: null },
  }));
}

function usage(agent: string | null) {
  const rows = AGENT_ROWS.map((a) => ({ agent: a.name, ...a.usage }));
  return agent ? rows.filter((r) => r.agent === agent) : rows;
}

function timeline(ticker: string | null, agent: string | null) {
  const event = (id: number, ago: number, type: string, sym: string | null, rest: Record<string, unknown> = {}) => ({ id, ts: iso(NOW - ago), type, actor: null, agent: null, ticker: sym, source: null, reason: null, status: null, halted: null, order_id: null, side: null, cycle_id: null, ...rest });
  const task = (id: number, ahead: number, sym: string, by: string, source: string, reason: string, attempts = 0) => ({ id: `task:${id}`, ts: iso(NOW + ahead), type: "task", ticker: sym, agent: by, source, reason, attempts });
  const date = (id: number, ahead: number, type: string, sym: string | null, reason: string) => ({ id: `calendar:${id}`, ts: iso(NOW + ahead), type, ticker: sym, agent: null, source: "demo", reason, attempts: 0 });
  const mine = <T extends { ticker: string | null; agent: string | null }>(rows: T[]) => rows.filter((r) => (!ticker || r.ticker === ticker) && (!agent || r.agent === agent));
  const held = [...new Set(positions().map((p) => p.ticker))].sort();
  const armed: { kind: string; tickers: string[]; settings: Record<string, unknown> }[] = [
    { kind: "price", tickers: [...new Set([...held, ...state.watch])].sort(), settings: { enabled: true, atr_k: 2, volume_multiplier: 2, volume_sessions: 20, level_distance_d: 0.5, gap_g: 1, cooldown_hours: 3 } },
    { kind: "earnings", tickers: held, settings: { enabled: true, window_days: 3 } },
    { kind: "calendar", tickers: [], settings: { enabled: true, countries: "United States", importance_min: "high", keywords: "CPI, FOMC, Payrolls, GDP", lead_minutes: 30 } },
    { kind: "market", tickers: [], settings: { enabled: true, thresholds: { SPY: 0.02, TLT: 0.015 } } },
  ];
  return {
    now: iso(NOW),
    planned: mine([
      task(12, 25 * MIN, "AMD", "portfolio_manager", "agent", "Check the hourly close against support"),
      task(13, 90 * MIN, "MACRO", "market_analyst", "alert_calendar", "Macro event in two hours: US CPI (month over month)"),
      date(1, 2 * HOUR, "macro", null, "US CPI (month over month)"),
      task(14, 20 * HOUR, "NVDA", "portfolio_manager", "manual", "Re-read the thesis after the CPI release"),
      date(2, 2 * DAY, "earnings", "COST", "Costco Wholesale earnings"),
    ]),
    past: mine([
      event(98, 12 * MIN, "task.delivered", "NVDA", { source: "alert_price", agent: "portfolio_manager", reason: "Price alert on NVDA: move 4.20 >= 2·ATR" }),
      event(95, 38 * MIN, "order.created", "NVDA", { order_id: 41, side: "buy" }),
      event(94, 39 * MIN, "proposal.decided", "NVDA", { actor: "portfolio_manager", status: "accepted" }),
      event(90, 3 * HOUR, "cycle.closed", "MSFT", { cycle_id: 1, status: "deferred" }),
      event(82, 26 * HOUR, "trade.closed", "XOM", { status: "tp" }),
      event(80, 27 * HOUR, "runtime.started", null),
    ]),
    armed: agent ? [] : armed.filter((r) => !ticker || r.tickers.includes(ticker)),
  };
}

// ---------------------------------------------------------------- dossiers

const DOSSIERS = ["NVDA", "MSFT", "AMD", "AAPL", "AVGO", "GOOGL", "JPM"];

function dossier(ticker: string) {
  const spec = UNIVERSE[ticker] ?? UNIVERSE.SPY;
  const px = priceOf(ticker);
  const held = LEDGER.find((p) => p.ticker === ticker);
  const invested = !!held;
  return {
    ticker,
    version: 3,
    updated_ts: iso(NOW - 18 * MIN),
    updated_by: "portfolio_manager",
    status: invested ? "monitoring" : ticker === "AVGO" ? "proposed" : "analyzing",
    identity: { name: spec.name, sector: spec.sector, industry: spec.industry, market_cap: spec.cap, currency: "USD", current_price: px, as_of: iso(NOW - 10 * MIN) },
    portfolio: {
      invested,
      qty: held?.qty ?? null,
      position_weight: held ? round((held.qty * px) / equity(), 4) : null,
      avg_entry_price: held?.avg ?? null,
      unrealized_pnl: held ? round((px - held.avg) * held.qty) : null,
      sector_exposure: round(0.41, 4),
      cash_fraction: round(CASH / equity(), 4),
    },
    desks: [
      { agent: "market_analyst", section: "Catalysts", text: "No relevant macro event in the next 48 hours; the sector follows the semiconductor cycle.", ts: iso(NOW - 40 * MIN), reference_date: iso(NOW), confidence: 0.7, status: "active" },
      { agent: "sentiment_analyst", section: "Positioning", text: "Sentiment improving, analyst positioning slightly up.", ts: iso(NOW - 38 * MIN), reference_date: iso(NOW), confidence: 0.6, status: "active" },
      { agent: "technical_analyst", section: "Setup", text: `Uptrend; support at ${round(px * 0.94)}, resistance at ${round(px * 1.06)}.`, ts: iso(NOW - 30 * MIN), reference_date: iso(NOW), confidence: 0.75, status: "active" },
      { agent: "fundamental_analyst", section: "Fundamentals", text: "Double-digit revenue growth, stable margins, no surprises expected from earnings.", ts: iso(NOW - 26 * MIN), reference_date: iso(NOW), confidence: 0.72, status: "active" },
      { agent: "risk_analyst", section: "Risk", text: "Risk per trade within 1%; technology sector above the attention threshold.", ts: iso(NOW - 20 * MIN), reference_date: iso(NOW), confidence: 0.8, status: "active" },
    ],
    thesis: {
      direction: "buy",
      conviction: 0.68,
      pro: ["Uptrend confirmed on the hourly timeframe", "Stable margins and upward earnings revision"],
      contro: ["Sector exposure already high", "Volatility above portfolio average"],
      time_horizon: "2–4 weeks",
      catalysts: [{ text: "Earnings release", date: iso(NOW + 12 * DAY).slice(0, 10) }],
      next_check_date: iso(NOW + DAY).slice(0, 10),
      author: "portfolio_manager",
      ts: iso(NOW - 16 * MIN),
    },
    proposal: {
      id: 501 + DOSSIERS.indexOf(ticker),
      status: state.proposalStatus.get(501 + DOSSIERS.indexOf(ticker))?.status ?? (ticker === "AVGO" || ticker === "GOOGL" ? "pending" : "accepted"),
      k_entry: 0.25,
      k_stop: 1.5,
      k_tp: 2.5,
      entry_price: round(px),
      stop_price: round(px * 0.94),
      target_price: round(px * 1.1),
      sizing_fraction: 0.08,
      risk_reward: 1.9,
      submitted_ts: iso(NOW - 45 * MIN),
    },
    risk: {
      verdict: "pass",
      rationale: "Risk per trade at 0.9%, position under 10%, R:R at 1.9.",
      guardrails: [
        { rule: "Risk per trade ≤ 1%", ok: true, detail: "0.9%" },
        { rule: "Position ≤ 10% of equity", ok: true, detail: "8.0%" },
        { rule: "Sector ≤ 30%", ok: false, detail: "Technology at 41%" },
        { rule: "R:R ≥ 1.5", ok: true, detail: "1.9" },
      ],
    },
    decisions: [
      { ts: iso(NOW - 16 * MIN), actor: "portfolio_manager", action: "propose", reason: "Clean setup on support with R:R at 1.9.", cycle_id: 2 },
      { ts: iso(NOW - 20 * MIN), actor: "risk_analyst", action: "endorse", reason: "Risk within limits, with a caveat on the sector.", cycle_id: 2 },
    ],
    lessons: [{ ts: iso(NOW - 8 * DAY), text: "Entries on the second pullback held up better than the breakout.", exit_reason: "take_profit" }],
    notes: [
      { id: 1, author: "luca", text: "Watch out for export limits: an announcement would change the thesis more than any earnings number.", ts: iso(NOW - 26 * HOUR) },
    ],
    stale_count: ticker === "AAPL" ? 1 : 0,
  };
}

function dossiers() {
  return DOSSIERS.map((ticker) => {
    const d = dossier(ticker);
    const held = LEDGER.some((p) => p.ticker === ticker);
    return {
      ticker,
      status: d.status,
      direction: d.thesis.direction,
      conviction: d.thesis.conviction,
      proposal_status: d.proposal.status,
      updated_ts: d.updated_ts,
      stale_count: d.stale_count,
      invested: held,
    };
  });
}

function proposals() {
  return DOSSIERS.map((ticker) => {
    const d = dossier(ticker);
    const pending = d.proposal.status === "pending";
    const decided = state.proposalStatus.get(d.proposal.id);
    return {
      id: d.proposal.id,
      ticker,
      agent: "portfolio_manager",
      status: decided?.status ?? d.proposal.status,
      direction: d.thesis.direction,
      conviction: d.thesis.conviction,
      sizing_fraction: d.proposal.sizing_fraction,
      risk_reward: d.proposal.risk_reward,
      submitted_ts: d.proposal.submitted_ts,
      decided_ts: decided?.decided_ts ?? (pending ? null : iso(NOW - 12 * MIN)),
      decided_by: decided?.decided_by ?? (pending ? null : "luca"),
      reason: "The trend is intact and the stop is close.",
      decision_reason: decided?.reason ?? (pending ? null : "I approve: risk is within limits."),
      cycle_id: 2,
    };
  });
}

// ---------------------------------------------------------------- news

const NEWS = [
  { ticker: "NVDA", source: "Reuters", headline: "Nvidia lifts guidance as data-center demand outruns supply",summary: "The company said accelerator orders extend into next year; margins stay near record highs.", themes: ["semiconductors", "earnings"], ago: 42*MIN },
  { ticker: "AMD", source: "Bloomberg", headline: "AMD wins a second hyperscaler for its latest accelerators", summary: "The deal adds volume in the second half, though pricing pressure remains.", themes: ["semiconductors"], ago: 2*HOUR },
  { ticker: "AVGO", source: "FT", headline: "Broadcom weighs a larger buyback after strong networking sales", summary: "Management pointed to custom silicon as the fastest-growing segment.", themes: ["semiconductors", "capital allocation"], ago: 4*HOUR },
  { ticker: "JPM", source: "WSJ", headline: "Banks brace for slower loan growth as rates stay higher", summary: "Analysts expect net interest income to peak this quarter.", themes: ["banks", "rates"], ago: 5*HOUR },
  { ticker: "GOOGL", source: "Reuters", headline: "Regulators widen their review of search distribution deals", summary: "A ruling is expected within weeks; remedies could reshape default placements.", themes: ["regulation", "internet"], ago: 7*HOUR },
  { ticker: "LLY", source: "Bloomberg", headline: "Eli Lilly expands manufacturing capacity for its weight-loss franchise", summary: "The new line should ease supply constraints from next quarter.", themes: ["health care"], ago: 9*HOUR },
  { ticker: "MSFT", source: "CNBC", headline: "Microsoft previews enterprise agents for its productivity suite", summary: "Pricing stays per seat, with usage-based add-ons for heavy users.", themes: ["software", "ai"], ago: 11*HOUR },
  { ticker: "XOM", source: "Reuters", headline: "Oil slips as inventories build for a third week", summary: "Refining margins narrow while demand stays steady.", themes: ["energy"], ago: 13*HOUR },
  { ticker: "AAPL", source: "FT", headline: "Apple services growth offsets a softer hardware quarter", summary: "Wearables lagged, but the installed base keeps expanding.", themes: ["hardware", "earnings"], ago: 15*HOUR },
  { ticker: "COST", source: "WSJ", headline: "Costco membership renewals hold near record levels", summary: "Traffic stays resilient even as basket sizes normalize.", themes: ["retail"], ago: 20*HOUR },
];

function news() {
  return NEWS.map((n, i) => ({
    id: 700 + i,
    headline: n.headline,
    summary: n.summary,
    url: null,
    source: n.source,
    provider: "rss",
    published_ts: iso(NOW - n.ago),
    fetched_ts: iso(NOW - n.ago + 4 * MIN),
    tickers: [n.ticker],
    themes: n.themes,
    image_url: null,
    has_full_text: true,
    in_portfolio: LEDGER.some((p) => p.ticker === n.ticker),
    in_watchlist: watchlist.some((w) => w.ticker === n.ticker),
    usage: { reads: (i * 3) % 7, citations: i % 3, forwards: i % 2 },
  }));
}

const calendar = [
  { kind: "earnings", ticker: "NVDA", title: "NVIDIA — Q3 results", days: 12, importance: "high", actual: null, forecast: "EPS 0.92", previous: "EPS 0.81" },
  { kind: "earnings", ticker: "MSFT", title: "Microsoft — Q1 results", days: 6, importance: "high", actual: null, forecast: "EPS 3.14", previous: "EPS 2.99" },
  { kind: "macro", ticker: null, title: "US CPI (month over month)", days: 3, importance: "high", actual: null, forecast: "0.2%", previous: "0.3%" },
  { kind: "macro", ticker: null, title: "FOMC rate decision", days: 9, importance: "high", actual: null, forecast: "hold", previous: "hold" },
  { kind: "macro", ticker: null, title: "Initial jobless claims", days: 1, importance: "medium", actual: null, forecast: "221k", previous: "218k" },
  { kind: "earnings", ticker: "AMD", title: "AMD — Q3 results", days: 18, importance: "medium", actual: null, forecast: "EPS 0.74", previous: "EPS 0.69" },
];

// ---------------------------------------------------------------- settings

const SETTINGS_SECTIONS = [
  {
    id: "runtime",
    title: "Runtime",
    items: [
      { key: "runtime.bar_timeframe", label: "Bar timeframe", description: "Global timeframe for indicators, trailing and alerts.", type: "enum", value: "1h", default: "1h", min: null, max: null, options: ["1m", "5m", "15m", "30m", "1h", "1d", "1w"], unit: null, apply: "restart", capital: false, overridden: false },
      { key: "runtime.max_parallel_cycles", label: "Parallel cycles", description: "How many ticker cycles may run at once.", type: "int", value: 3, default: 3, min: 1, max: 10, options: null, unit: null, apply: "live", capital: false, overridden: true },
      { key: "runtime.cycle_message_budget", label: "Cycle message budget", description: "Global budget that stops runaway loops.", type: "int", value: 40, default: 30, min: 5, max: 200, options: null, unit: "messages", apply: "live", capital: false, overridden: false },
    ],
  },
  {
    id: "risk",
    title: "Risk limits",
    items: [
      { key: "risk.max_risk_per_trade_fraction", label: "Risk per trade", description: "Maximum loss accepted on a single trade.", type: "float", value: 0.01, default: 0.01, min: 0.001, max: 0.05, options: null, unit: "fraction", apply: "live", capital: true, overridden: false },
      { key: "risk.max_position_fraction", label: "Max position", description: "Largest share of equity in one position.", type: "float", value: 0.1, default: 0.1, min: 0.01, max: 0.25, options: null, unit: "fraction", apply: "live", capital: true, overridden: true },
      { key: "risk.max_open_positions", label: "Max open positions", description: "Hard cap on concurrent positions.", type: "int", value: 30, default: 30, min: 1, max: 60, options: null, unit: null, apply: "live", capital: false, overridden: false },
    ],
  },
  {
    id: "schedule",
    title: "Schedule",
    items: [
      { key: "schedule.data_refresh", label: "Data refresh", description: "When watchlist and portfolio data are refreshed.", type: "time", value: "15:30", default: "15:30", min: null, max: null, options: null, unit: "America/New_York", apply: "restart", capital: false, overridden: false },
      { key: "schedule.alert_cooldown_hours", label: "Alert cooldown", description: "Minimum gap between alerts on the same ticker.", type: "int", value: 3, default: 3, min: 1, max: 24, options: null, unit: "hours", apply: "live", capital: false, overridden: false },
    ],
  },
  {
    id: "alerts",
    title: "Alert rules",
    items: [
      { key: "alerts.price.enabled", label: "Price alerts enabled", type: "bool", value: true, default: true, min: null, max: null, options: null, unit: null, apply: "live", capital: false, overridden: false },
      { key: "alerts.price.atr_k", label: "Price alert ATR multiplier (k)", type: "float", value: 2, default: 2, min: 0.1, max: 10, options: null, unit: "×ATR", apply: "live", capital: false, overridden: false },
      { key: "alerts.price.volume_multiplier", label: "Volume multiplier (m)", type: "float", value: 2, default: 2, min: 0.1, max: 10, options: null, unit: "×avg", apply: "live", capital: false, overridden: false },
      { key: "alerts.price.volume_sessions", label: "Volume sessions (N)", type: "int", value: 20, default: 20, min: 1, max: 252, options: null, unit: "sessions", apply: "live", capital: false, overridden: false },
      { key: "alerts.price.level_distance_d", label: "Level distance (d)", type: "float", value: 0.5, default: 0.5, min: 0, max: 5, options: null, unit: "×ATR", apply: "live", capital: false, overridden: false },
      { key: "alerts.price.gap_g", label: "Opening gap (g)", type: "float", value: 1, default: 1, min: 0, max: 10, options: null, unit: "×ATR", apply: "live", capital: false, overridden: false },
      { key: "alerts.price.cooldown_hours", label: "Cooldown (hours)", type: "int", value: 3, default: 3, min: 0, max: 168, options: null, unit: "hours", apply: "live", capital: false, overridden: false },
      { key: "alerts.earnings.enabled", label: "Earnings alerts enabled", type: "bool", value: true, default: true, min: null, max: null, options: null, unit: null, apply: "live", capital: false, overridden: false },
      { key: "alerts.earnings.window_days", label: "Earnings window (days)", type: "int", value: 3, default: 3, min: 1, max: 30, options: null, unit: "days", apply: "live", capital: false, overridden: false },
      { key: "alerts.calendar.enabled", label: "Macro calendar alerts enabled", type: "bool", value: true, default: true, min: null, max: null, options: null, unit: null, apply: "live", capital: false, overridden: false },
      { key: "alerts.calendar.countries", label: "Countries", type: "string", value: "United States", default: "United States", min: null, max: null, options: null, unit: null, apply: "live", capital: false, overridden: false },
      { key: "alerts.calendar.importance_min", label: "Minimum importance", type: "enum", value: "high", default: "high", min: null, max: null, options: ["low", "medium", "high"], unit: null, apply: "live", capital: false, overridden: false },
      { key: "alerts.calendar.keywords", label: "Keyword allowlist", type: "string", value: "CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE, Unemployment, Retail Sales, PPI, ISM", default: "CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE, Unemployment, Retail Sales, PPI, ISM", min: null, max: null, options: null, unit: null, apply: "live", capital: false, overridden: false },
      { key: "alerts.calendar.lead_minutes", label: "Lead time (minutes)", type: "int", value: 30, default: 30, min: 1, max: 1440, options: null, unit: "minutes", apply: "live", capital: false, overridden: false },
    ],
  },
  {
    id: "approval",
    title: "Approval",
    items: [
      { key: "approval_mode", label: "Order approval", description: "Manual keeps every order in the queue for you; auto skips the queue.", type: "enum", value: "manual", default: "manual", min: null, max: null, options: ["manual", "auto"], unit: null, apply: "live", capital: true, overridden: false },
    ],
  },
];

const PROMPTS: Record<string, string> = {
  portfolio_manager:
    "You are the Portfolio Manager of a stock-only, USD-only portfolio.\n\nYou receive alerts, open one analysis cycle per ticker, ask the specialists for evidence and decide: accept, defer or ask for more.\n\nRisk and sizing come from deterministic tools. Never invent a number: read it from a tool. When the picture is enough, close the cycle with a decision and a next check date.",
  technical_analyst:
    "You are the Technical Analyst. Read price, volume and indicators from the deterministic tools only.\n\nDescribe trend, support and resistance, volatility and the setup you would trade. State what would invalidate it. You do not size or place orders.",
};

// ---------------------------------------------------------------- reads

type DemoAction = {
  id: number;
  command: string;
  payload: Record<string, unknown>;
  summary: string;
  capital: boolean;
  status: string;
  preview: unknown;
  result_reasons: string[];
  decided_ts: string | null;
  decided_by: string | null;
  conversation_id: number;
};

const BASE_ACTIONS: DemoAction[] = [
  { id: 1, command: "decide_proposal", payload: { proposal_id: 505, action: "accept", confirm: true }, summary: "Accept the AVGO proposal", capital: true, status: "pending", preview: { ok: true, reasons: [], detail: { sizing_fraction: 0.08, risk_reward: 1.9 } }, result_reasons: [], decided_ts: null, decided_by: null, conversation_id: 1 },
  { id: 2, command: "approve_order", payload: { order_id: 302, confirm: true }, summary: "Approve order 302 (AVGO)", capital: true, status: "pending", preview: { ok: true, reasons: [], detail: { notional: 2_574 } }, result_reasons: [], decided_ts: null, decided_by: null, conversation_id: 1 },
];

function actionView<T extends DemoAction>(a: T): T {
  const update = state.bridgeActions.get(a.id);
  return update ? { ...a, ...update } : a;
}

function bridgeActions() {
  return BASE_ACTIONS.map(actionView);
}

type DemoMessage = {
  id: number;
  conversation_id: number;
  author: string;
  kind: string;
  text: string;
  ts: string;
  context: unknown;
  refs: unknown[];
  action: DemoAction | null;
};

const BASE_MESSAGES: Record<number, DemoMessage[]> = {
  1: [
    { id: 1, conversation_id: 1, author: "luca", kind: "text", text: "What requires my attention today?", ts: iso(NOW - 2 * DAY), context: null, refs: [], action: null },
    { id: 2, conversation_id: 1, author: "bridge", kind: "text", text: "Two proposals awaiting, an order to approve and the NVDA cycle in progress. Nothing else urgent.", ts: iso(NOW - 2 * DAY + 2 * MIN), context: null, refs: [], action: null },
    { id: 3, conversation_id: 1, author: "luca", kind: "text", text: "Show me the AVGO proposal.", ts: iso(NOW - 45 * MIN), context: null, refs: [], action: null },
    { id: 4, conversation_id: 1, author: "bridge", kind: "action", text: "I have prepared the AVGO proposal approval: 8% of capital, R:R 1.9.", ts: iso(NOW - 40 * MIN), context: null, refs: [{ type: "proposal", id: "505", label: "AVGO" }], action: BASE_ACTIONS[0] },
  ],
  2: [
    { id: 11, conversation_id: 2, author: "luca", kind: "text", text: "Why is NVDA at the top of the list this morning?", ts: iso(NOW - 5 * HOUR), context: null, refs: [{ type: "ticker", id: "NVDA", label: "NVDA" }], action: null },
    { id: 12, conversation_id: 2, author: "bridge", kind: "agent_relay", text: "Double the volume vs the 20-session average and the 132 support holding. Technical confirms the setup; Risk flags the sector at 41%.", ts: iso(NOW - 4 * HOUR), context: null, refs: [{ type: "agent", id: "technical_analyst", label: "Technical Analyst" }], action: null },
  ],
};

function conversationMessages(id: number): DemoMessage[] {
  const base = (BASE_MESSAGES[id] ?? []).map((m) => (m.action ? { ...m, action: actionView(m.action) } : m));
  return [...base, ...(state.bridgeMessages.get(id) ?? [])];
}

function conversations() {
  const base = [
    { id: 1, title: "Morning review", created_ts: iso(NOW - 2 * DAY) },
    { id: 2, title: "Why is NVDA at the top", created_ts: iso(NOW - 5 * HOUR) },
  ];
  return base.map((c) => {
    const messages = conversationMessages(c.id);
    const last = messages.at(-1);
    return {
      ...c,
      updated_ts: last?.ts ?? c.created_ts,
      message_count: messages.length,
      status: "idle",
      archived: false,
      last_message: last ? { author: last.author, text: last.text, ts: last.ts } : null,
      pending_actions: bridgeActions().filter((a) => a.conversation_id === c.id && a.status === "pending").length,
    };
  });
}

function watchlistRead() {
  return [...state.watch].map(
    (ticker) =>
      watchlist.find((w) => w.ticker === ticker) ?? { ticker, added_by: "luca", added_ts: iso(NOW), note: null },
  );
}

export function demoRead(name: string, params: Record<string, unknown>): unknown {
  switch (name) {
    case "portfolio":
      return { ts: iso(NOW), equity: equity(), cash: CASH, positions: LEDGER.map((p) => ({ ticker: p.ticker, qty: p.qty, avg_entry_price: p.avg, current_price: priceOf(p.ticker), market_value: round(p.qty * priceOf(p.ticker)), unrealized_pl: round((priceOf(p.ticker) - p.avg) * p.qty) })) };
    case "equity_history":
      return equityHistory();
    case "portfolio_summary":
      return {
        ts: iso(NOW), equity: equity(), cash: CASH, invested: round(invested()), cash_reserve_fraction: round(CASH / equity(), 4),
        day_change: round(equity() - DAY_START_EQUITY), day_change_fraction: round(equity() / DAY_START_EQUITY - 1, 4),
        unrealized_pnl: round(openPnl()), realized_pnl_today: 428.5, positions_count: LEDGER.length, snapshot_age_s: 120, halted: false,
      };
    case "positions":
      return positions();
    case "allocation": {
      const total = equity();
      const bySector = new Map<string, number>();
      for (const p of LEDGER) {
        const sector = UNIVERSE[p.ticker]?.sector ?? "Other";
        bySector.set(sector, (bySector.get(sector) ?? 0) + p.qty * priceOf(p.ticker));
      }
      return {
        by_sector: [...bySector.entries()].map(([sector, value]) => ({ sector, value: round(value), weight: round(value / total, 4), limit: 0.3 })),
        by_position: LEDGER.map((p) => ({ ticker: p.ticker, value: round(p.qty * priceOf(p.ticker)), weight: round((p.qty * priceOf(p.ticker)) / total, 4), limit: 0.1 })),
        cash: { value: CASH, weight: round(CASH / total, 4), min_reserve: 0.05 },
      };
    }
    case "performance":
      return {
        period: params.period ?? "1M", from: iso(NOW - 30 * DAY), to: iso(NOW), observations: 30,
        return_fraction: 0.0421, realized_pnl: 3_186.4, unrealized_pnl: round(openPnl()), max_drawdown_fraction: -0.0183, current_drawdown_fraction: -0.0061,
        volatility_annualized: 0.148, sharpe: 1.42, sortino: 1.91, win_rate: 0.58, profit_factor: 1.74, expectancy: 318.6, expectancy_r: 0.62,
        trades_closed: CLOSED.length,
        benchmark: { ticker: "SPY", return_fraction: 0.0274, beta: 0.92, correlation: 0.81 },
        insufficient: [],
      };
    case "attribution":
      return {
        by_position: LEDGER.map((p) => ({ ticker: p.ticker, pnl: round((priceOf(p.ticker) - p.avg) * p.qty), contribution_fraction: round(((priceOf(p.ticker) - p.avg) * p.qty) / Math.max(Math.abs(openPnl()), 1), 3) })),
        by_sector: [{ sector: "Technology", pnl: round(openPnl() * 0.72), contribution_fraction: 0.72 }, { sector: "Health care", pnl: round(openPnl() * 0.18), contribution_fraction: 0.18 }, { sector: "Financials", pnl: round(openPnl() * 0.1), contribution_fraction: 0.1 }],
        by_agent: AGENT_ROWS.slice(1).map((a, i) => ({ agent: a.name, pnl: round(openPnl() * [0.32, 0.08, 0.28, 0.12, 0.2][i]), contribution_fraction: [0.32, 0.08, 0.28, 0.12, 0.2][i], trades: [3, 1, 4, 2, 2][i] })),
      };
    case "trades":
      return trades();
    case "orders":
      return orders();
    case "order": {
      const id = Number(params.id);
      return orders().find((o) => o.id === id) ?? null;
    }
    case "watchlist":
      return watchlistRead();
    case "watchlist_activity":
      return [
        { id: 12, ts: iso(NOW - 18 * MIN), action: "add", ticker: "COST", reason: "Defensive staples with steady membership renewals.", actor: "portfolio_manager" },
        { id: 11, ts: iso(NOW - 2 * HOUR), action: "remove", ticker: "PYPL", reason: "Thesis invalidated: checkout share keeps shrinking.", actor: "portfolio_manager" },
        { id: 10, ts: iso(NOW - 6 * HOUR), action: "add", ticker: "LLY", reason: "Supply expansion should ease the weight-loss bottleneck.", actor: "fundamental_analyst" },
        { id: 9, ts: iso(NOW - 2 * DAY), action: "add", ticker: "JPM", reason: "Rates stay higher for longer; net interest income holds.", actor: "market_analyst" },
        { id: 8, ts: iso(NOW - 3 * DAY), action: "add", ticker: "NVDA", reason: "Starter watchlist", actor: "system:seed" },
      ].slice(0, Number(params.limit ?? 20));
    case "inbox":
      return inbox;
    case "bars":
      return barsFor(String(params.ticker ?? "NVDA").toUpperCase(), params.timeframe as string | null, Number(params.limit ?? 600));
    case "indicators": {
      const ticker = String(params.ticker ?? "NVDA").toUpperCase();
      const timeframe = String(params.timeframe ?? "1h");
      const bars = barsFor(ticker, timeframe, Number(params.limit ?? 600));
      const closes = bars.map((b) => b.close);
      const names = String(params.names ?? "ema20").split(",").filter(Boolean);
      const indicators: Record<string, (number | null)[]> = {};
      for (const n of names) {
        if (n === "ema20") indicators.ema20 = ema(closes, 20);
        else if (n === "sma50") indicators.sma50 = sma(closes, 50);
        else if (n === "rsi14") indicators.rsi14 = rsi(closes, 14);
        else if (n === "atr14") indicators.atr14 = atr(bars, 14);
        else if (n === "macd") indicators.macd = ema(closes, 12).map((v, i) => (v === null ? null : round(v - (ema(closes, 26)[i] ?? v))));
      }
      // `series` carries the bar timestamps: the chart aligns an indicator point to its bar.
      return { ticker, timeframe, series: bars.map((b) => b.time), indicators };
    }
    case "annotations": {
      const ticker = String(params.ticker ?? "NVDA").toUpperCase();
      const px = priceOf(ticker);
      return [
        { id: "a-1", ticker, timeframe: null, author: "luca", created_at: iso(NOW - 2 * DAY), updated_at: iso(NOW - 2 * DAY), status: "active", struck_by: null, struck_at: null, drawing: { type: "horizontal_line", points: [{ time: Math.floor((NOW - 2 * DAY) / 1000), price: round(px * 0.96) }], text: "support" } },
        { id: "a-2", ticker, timeframe: null, author: "technical_analyst", created_at: iso(NOW - 6 * HOUR), updated_at: iso(NOW - 6 * HOUR), status: "active", struck_by: null, struck_at: null, drawing: { type: "horizontal_line", points: [{ time: Math.floor((NOW - 6 * HOUR) / 1000), price: round(px * 1.04) }], text: "resistance" } },
      ];
    }
    case "cycles":
      return cycles().filter((c) => !params.ticker || c.ticker === params.ticker).slice(0, Number(params.limit ?? 10));
    case "cycle":
      return cycles().find((c) => c.id === Number(params.id)) ?? null;
    case "ticker_state":
      return tickerState(String(params.ticker ?? "NVDA").toUpperCase());
    case "chat":
      return chatMessages(String(params.agent ?? "portfolio_manager"), String(params.topic ?? "cockpit"));
    case "chat_topics":
      return chatTopics(String(params.agent ?? "portfolio_manager"));
    case "agents":
      return agentsRead();
    case "tool_calls":
      return toolCalls((params.agent as string) ?? null, Number(params.limit ?? 100));
    case "usage":
      return usage((params.agent as string) ?? null);
    case "dossiers":
      return dossiers();
    case "dossier": {
      const ticker = String(params.ticker ?? "NVDA").toUpperCase();
      return DOSSIERS.includes(ticker) ? dossier(ticker) : null;
    }
    case "dossier_history":
      return [
        { version: 3, ts: iso(NOW - 18 * MIN), author: "portfolio_manager", sections_changed: ["thesis", "proposal"] },
        { version: 2, ts: iso(NOW - 6 * HOUR), author: "technical_analyst", sections_changed: ["desks"] },
        { version: 1, ts: iso(NOW - 2 * DAY), author: "portfolio_manager", sections_changed: ["identity"] },
      ];
    case "proposals": {
      const all = proposals();
      return all.filter((p) => (!params.status || p.status === params.status) && (!params.ticker || p.ticker === params.ticker));
    }
    case "news":
      return { items: news(), next_before: null };
    case "news_item": {
      const item = news().find((n) => n.id === Number(params.id));
      return item ? { ...item, full_text: `${item.summary}\n\nThe full article is not part of the demo dataset.`, usage_detail: [{ agent: "market_analyst", kind: "read", ts: iso(NOW - HOUR), cycle_id: 2, chat_id: null, topic: "NVDA", note: null }] } : null;
    }
    case "news_sources":
      return [
        { id: 1, provider: "rss", name: "Reuters — markets", url: "https://example.com/reuters.xml", enabled: true, status: "ok", last_fetch_ts: iso(NOW - 12 * MIN), last_error: null, items_24h: 42 },
        { id: 2, provider: "rss", name: "Bloomberg — technology", url: "https://example.com/bloomberg.xml", enabled: true, status: "ok", last_fetch_ts: iso(NOW - 20 * MIN), last_error: null, items_24h: 27 },
        { id: 3, provider: "alpaca", name: "Alpaca news", url: null, enabled: false, status: "unavailable", last_fetch_ts: null, last_error: "Demo: no provider credentials.", items_24h: 0 },
      ];
    case "calendar":
      return calendar
        .map((e, i) => ({ id: 800 + i, ts: iso(NOW + e.days * DAY), title: e.title, country: e.ticker ? "US" : "US", ticker: e.ticker, importance: e.importance, actual: e.actual, forecast: e.forecast, previous: e.previous, source: "demo", in_portfolio: !!e.ticker && LEDGER.some((p) => p.ticker === e.ticker), in_watchlist: !!e.ticker && watchlist.some((w) => w.ticker === e.ticker) }))
        .filter((e) => !params.kind || (params.kind === "earnings" ? e.ticker !== null : e.ticker === null));
    case "settings":
      return { version: 4, updated_ts: iso(NOW - 48 * HOUR), updated_by: "luca", pending_restart: [], sections: SETTINGS_SECTIONS };
    case "settings_history":
      return [
        { version: 4, ts: iso(NOW - 48 * HOUR), actor: "luca", reason: "I reduce the max weight after October volatility", changes: [{ key: "risk.max_position_fraction", old: 0.12, new: 0.1 }] },
        { version: 3, ts: iso(NOW - 9 * DAY), actor: "luca", reason: "More cycles in parallel", changes: [{ key: "runtime.max_parallel_cycles", old: 2, new: 3 }] },
      ];
    case "agent_configs":
      return AGENT_ROWS.map((a, i) => ({ agent: a.name, role: a.role, model: "demo-model", endpoint: "demo://local", effort: a.name === "portfolio_manager" ? "high" : "medium", daily_budget_usd: 5, today_cost: a.usage.cost, prompt_version: i === 0 ? 3 : 1, prompt_updated_ts: iso(NOW - (i + 1) * DAY) }));
    case "prompt": {
      const agent = String(params.agent ?? "portfolio_manager");
      return { agent, version: agent === "portfolio_manager" ? 3 : 1, text: PROMPTS[agent] ?? PROMPTS.portfolio_manager, updated_ts: iso(NOW - 2 * DAY), updated_by: "luca", reason: "Demo dataset", is_default: false };
    }
    case "prompt_history":
      return [
        { version: 3, ts: iso(NOW - 2 * DAY), actor: "luca", reason: "Clarifies the boundary with the Risk Gate", chars: 412 },
        { version: 2, ts: iso(NOW - 11 * DAY), actor: "luca", reason: "Adds the cycle budget", chars: 388 },
        { version: 1, ts: iso(NOW - 30 * DAY), actor: "luca", reason: "First draft", chars: 331 },
      ];
    case "secrets":
      return [
        { name: "ALPACA_API_KEY", label: "Alpaca API key", set: false, last4: null, updated_ts: null, updated_by: null, source: "none", test: null },
        { name: "ALPACA_API_SECRET", label: "Alpaca secret", set: false, last4: null, updated_ts: null, updated_by: null, source: "none", test: null },
        { name: "LLM_API_KEY", label: "LLM API key", set: false, last4: null, updated_ts: null, updated_by: null, source: "none", test: null },
      ];
    case "runtime_health":
      return {
        version: "0.0.0-demo", commit: null, started_ts: iso(NOW - 3 * HOUR), uptime_s: 10_800,
        db: { path_label: "demo (in memory)", size_bytes: null, wal_bytes: null, alert_mb: null, last_backup_ts: iso(NOW - DAY) },
        jobs: [
          { name: "data_refresh", last_run_ts: iso(NOW - 6 * HOUR), last_status: "ok", last_error: null, next_run_ts: iso(NOW + 18 * HOUR) },
          { name: "retention", last_run_ts: iso(NOW - DAY), last_status: "ok", last_error: null, next_run_ts: iso(NOW + 6 * HOUR) },
        ],
        errors: [], sse_clients: 0,
        broker: { ok: null, detail: "Demo: no broker is connected." },
        llm: { ok: null, detail: "Demo: no model endpoint is called." },
      };
    case "backups":
      return [
        { name: "office-2026-12-05.db", ts: iso(NOW - DAY), size_bytes: 4_812_000 },
        { name: "office-2026-12-04.db", ts: iso(NOW - 2 * DAY), size_bytes: 4_760_000 },
        { name: "office-2026-12-03.db", ts: iso(NOW - 3 * DAY), size_bytes: 4_690_000 },
      ];
    case "risk_gate_rules": {
      const thresholds = (key: string, value: number, min: number, max: number, step: number, unit: "fraction" | "days" | "count" | "ratio") => ({
        key, value, min, max, step, unit,
      });
      return {
        version: 3,
        rules: [
          { key: "rule.no_short.enabled", label: "No short", description: "Blocks sells without an open position to cover.", enabled: true, locked: false, thresholds: [] },
          { key: "rule.earnings_embargo.enabled", label: "Earnings embargo", description: "Blocks new entries within the embargo window before earnings.", enabled: true, locked: false, thresholds: [thresholds("earnings_embargo_days", 0, 0, 10, 1, "days")] },
          { key: "rule.max_open_positions.enabled", label: "Max open positions", description: "Caps the number of concurrent open positions.", enabled: true, locked: false, thresholds: [thresholds("max_open_positions", 30, 1, 100, 1, "count")] },
          { key: "rule.risk_per_trade.enabled", label: "Risk per trade", description: "Maximum loss accepted on a single trade.", enabled: true, locked: false, thresholds: [thresholds("max_risk_per_trade_fraction", 0.01, 0.001, 0.05, 0.001, "fraction")] },
          { key: "rule.position_size.enabled", label: "Max position size", description: "Largest share of equity in one position.", enabled: true, locked: false, thresholds: [thresholds("max_position_fraction", 0.1, 0.01, 0.25, 0.001, "fraction")] },
          { key: "rule.sector_exposure.enabled", label: "Max sector exposure", description: "Maximum exposure to a single sector.", enabled: true, locked: false, thresholds: [thresholds("max_sector_fraction", 0.3, 0.05, 0.6, 0.001, "fraction")] },
          { key: "rule.cash_reserve.enabled", label: "Cash reserve", description: "Minimum cash reserve after an order executes.", enabled: true, locked: false, thresholds: [thresholds("min_cash_reserve_fraction", 0.05, 0, 0.5, 0.001, "fraction")] },
          { key: "rule.risk_reward.enabled", label: "Risk / reward", description: "Minimum reward-to-risk ratio per trade.", enabled: true, locked: false, thresholds: [thresholds("min_risk_reward_ratio", 1.5, 1, 10, 0.1, "ratio")] },
          { key: "rule.system_halt.enabled", label: "System halt", description: "Emergency stop: blocks all orders. Always on, cannot be switched off.", enabled: true, locked: true, thresholds: [] },
        ],
      };
    }
    case "risk_limits":
      return {
        version: 3, updated_ts: iso(NOW - 6 * DAY), updated_by: "luca",
        limits: { max_risk_per_trade_fraction: 0.01, max_position_fraction: 0.1, max_sector_fraction: 0.3, max_open_positions: 30, min_cash_reserve_fraction: 0.05, min_risk_reward_ratio: 1.5, earnings_embargo_days: 0 },
        bounds: { max_risk_per_trade_fraction: { min: 0.001, max: 0.05 }, max_position_fraction: { min: 0.01, max: 0.25 }, max_sector_fraction: { min: 0.05, max: 0.6 }, max_open_positions: { min: 1, max: 60 }, min_cash_reserve_fraction: { min: 0, max: 0.5 }, min_risk_reward_ratio: { min: 1, max: 4 }, earnings_embargo_days: { min: 0, max: 10 } },
        usage: [
          { limit: "max_position_fraction", current: 0.084, threshold: 0.1, status: "near", detail: "NVDA at 8.4% of equity" },
          { limit: "max_sector_fraction", current: 0.41, threshold: 0.3, status: "breach", detail: "Technology is above the sector limit" },
          { limit: "min_cash_reserve_fraction", current: round(CASH / equity(), 4), threshold: 0.05, status: "ok", detail: null },
          { limit: "max_open_positions", current: LEDGER.length, threshold: 30, status: "ok", detail: null },
        ],
      };
    case "risk_limits_history":
      return [
        { version: 3, ts: iso(NOW - 6 * DAY), actor: "luca", reason: "I reduce the max weight after October volatility", before: { max_position_fraction: 0.12 }, after: { max_position_fraction: 0.1 } },
        { version: 2, ts: iso(NOW - 41 * DAY), actor: "luca", reason: "Stricter min R:R for breakouts", before: { min_risk_reward_ratio: 1.3 }, after: { min_risk_reward_ratio: 1.5 } },
      ];
    case "bridge_conversations":
      return conversations();
    case "bridge_conversation": {
      const id = Number(params.id ?? 1);
      const summary = conversations().find((c) => c.id === id) ?? conversations()[0];
      return {
        id: summary.id,
        title: summary.title,
        created_ts: summary.created_ts,
        updated_ts: summary.updated_ts,
        status: "idle",
        archived: false,
        messages: conversationMessages(summary.id),
      };
    }
    case "bridge_actions": {
      const all = bridgeActions();
      return params.status ? all.filter((a) => a.status === params.status) : all;
    }
    case "briefing": {
      const items = [
        { id: "b1", type: "order_pending", ts: iso(NOW - 42 * MIN), title: "Order 302 waits for approval", detail: "AVGO, 12 shares at 214.50", ticker: "AVGO", ref: { type: "order", id: "302" }, severity: "attention" },
        { id: "b2", type: "proposal_pending", ts: iso(NOW - 45 * MIN), title: "AVGO proposal pending", detail: "8% of equity, R:R 1.9", ticker: "AVGO", ref: { type: "proposal", id: "505" }, severity: "attention" },
        { id: "b3", type: "alert", ts: iso(NOW - 2 * HOUR), title: "Technology is above the sector limit", detail: "Technology at 41% against a 30% limit", ticker: null, ref: null, severity: "critical" },
        { id: "b4", type: "trade", ts: iso(NOW - 6 * HOUR), title: "Trade closed: MSFT", detail: "+493.6 on 14 shares", ticker: "MSFT", ref: { type: "trade", id: "210" }, severity: "info" },
      ].filter((item) => !state.briefingSeen || item.ts > state.briefingSeen);
      return {
        since: iso(NOW - DAY), generated_ts: iso(NOW - 30 * MIN), summary_text: "Portfolio stable, two decisions pending and a warning on the technology sector weight.", summary_ts: iso(NOW - 30 * MIN),
        portfolio: { value: equity(), change: round(equity() - DAY_START_EQUITY), change_fraction: round(equity() / DAY_START_EQUITY - 1, 4) },
        counts: {
          trades: items.filter((i) => i.type === "trade").length,
          orders_pending: orders().filter((o) => o.approval_status === "pending").length,
          proposals_pending: proposals().filter((p) => p.status === "pending").length,
          proposals_decided: proposals().filter((p) => p.status !== "pending").length,
          alerts: items.filter((i) => i.type === "alert").length,
          agent_errors: 0,
        },
        items,
      };
    }
    case "health":
      return {
        account_label: "DEMO · paper account", runtime_version: "demo", halted: state.halted,
        broker_stream_connected: false, broker_configured: false, next_scheduler_due_ts: iso(NOW + 18 * HOUR),
        db_size_bytes: 0, last_event_id: 0,
      };
    case "closed_trades": {
      const found = trades()
        .filter((t) => t.closed_ts && (!params.ticker || t.ticker === params.ticker) && (!params.exit_reason || t.exit_reason === params.exit_reason) && (!params.closed_from || t.closed_ts >= String(params.closed_from)))
        .filter((t) => !params.result || (params.result === "win" ? (t.pnl ?? 0) > 0 : (t.pnl ?? 0) < 0))
        .sort((a, b) => String(b.closed_ts).localeCompare(String(a.closed_ts)));
      return { found: found.length, trades: found.slice(0, Number(params.limit ?? 12)).map((t) => ({ ...t, multiple_of_initial_risk: t.r_multiple })) };
    }
    case "trade_reviews":
      return tradeReviews(Number(params.trade_id));
    case "analysis_map":
      return analysisMap(Number(params.id));
    case "timeline":
      return timeline(params.ticker ? String(params.ticker) : null, params.agent ? String(params.agent) : null);
    case "scheduled_tasks": {
      const base = [
        { id: 1, agent: "portfolio_manager", chat: "NVDA", when_ts: iso(NOW - 12 * MIN), source: "alert_price", reason: "Price alert on NVDA: move 4.20 >= 2·ATR", status: "delivered", data: { ticker: "NVDA", conditions: ["move"] } },
        { id: 2, agent: "portfolio_manager", chat: "MSFT", when_ts: iso(NOW - 3 * HOUR), source: "alert_earnings", reason: "Earnings in 2 trading days (2026-01-07 (before market))", status: "delivered", data: { ticker: "MSFT" } },
        { id: 3, agent: "portfolio_manager", chat: "Macro", when_ts: iso(NOW + HOUR), source: "alert_calendar", reason: "Macro event 'US CPI (month over month)' in 30 minutes", status: "pending", data: { event_id: "ev-cpi", event_name: "US CPI" } },
      ];
      return base.filter((t) => !params.source || t.source === params.source).slice(0, Number(params.limit ?? 20));
    }
    default:
      return [];
  }
}

// ---------------------------------------------------------------- commands

type Command = { ok: boolean; data: Record<string, unknown>; reasons: string[] };

type ProposalDecision = { status: string; decided_ts: string; decided_by: string; reason: string };
type ActionDecision = { status: string; decided_ts: string; decided_by: string };
type OrderOverride = { status: string; approval_status: string; rejection_reason?: string | null; updated_ts?: string };

const state = {
  halted: false,
  inboxRead: new Set<number>(),
  watch: new Set(watchlist.map((w) => w.ticker)),
  orderStatus: new Map<number, OrderOverride>(),
  proposalStatus: new Map<number, ProposalDecision>(),
  bridgeActions: new Map<number, ActionDecision>(),
  bridgeMessages: new Map<number, DemoMessage[]>(),
  briefingSeen: null as string | null,
  messageId: 500,
  reviews: [] as { trade_id: number; author: string; version: number; ts: string; decision_quality: string; reasoning: string; lesson: string | null }[],
};

export function demoCommand(name: string, payload: Record<string, unknown>): Command {
  const note = { demo: true, applied: name };
  const settleAction = (action: DemoAction, status: string) =>
    state.bridgeActions.set(action.id, { status, decided_ts: iso(Date.now()), decided_by: "luca" });

  switch (name) {
    case "halt":
      state.halted = true;
      return { ok: true, data: note, reasons: [] };
    case "resume":
      state.halted = false;
      return { ok: true, data: note, reasons: [] };
    case "mark_inbox_read": {
      const id = Number(payload.item_id);
      state.inboxRead.add(id);
      const item = inbox.find((i) => i.id === id);
      if (item) item.read = true;
      return { ok: true, data: note, reasons: [] };
    }
    case "review_trade": {
      const id = Number(payload.trade_id);
      const own = state.reviews.filter((r) => r.trade_id === id);
      state.reviews.unshift({ trade_id: id, author: "luca", version: own.length + 1, ts: iso(Date.now()), decision_quality: String(payload.decision_quality), reasoning: String(payload.reasoning), lesson: payload.lesson ? String(payload.lesson) : null });
      return { ok: true, data: note, reasons: [] };
    }
    case "add_watchlist":
      state.watch.add(String(payload.ticker ?? "").toUpperCase());
      return { ok: true, data: note, reasons: [] };
    case "remove_watchlist":
      state.watch.delete(String(payload.ticker ?? "").toUpperCase());
      return { ok: true, data: note, reasons: [] };
    case "approve_order": {
      const id = Number(payload.order_id);
      state.orderStatus.set(id, { status: "filled", approval_status: "approved", updated_ts: iso(Date.now()) });
      // A confirmed Assistant action for the same order is settled too.
      for (const action of BASE_ACTIONS) {
        if (action.command === "approve_order" && Number(action.payload.order_id) === id) settleAction(action, "executed");
      }
      return { ok: true, data: note, reasons: [] };
    }
    case "reject_order": {
      const id = Number(payload.order_id);
      state.orderStatus.set(id, {
        status: "rejected",
        approval_status: "rejected",
        rejection_reason: String(payload.reason ?? "Rejected in the demo"),
        updated_ts: iso(Date.now()),
      });
      return { ok: true, data: note, reasons: [] };
    }
    case "decide_proposal": {
      const id = Number(payload.proposal_id);
      const verdict = String(payload.action ?? "accept");
      const status = verdict === "accept" ? "accepted" : verdict === "reject" ? "rejected" : verdict === "defer" ? "deferred" : "asked";
      state.proposalStatus.set(id, {
        status,
        decided_ts: iso(Date.now()),
        decided_by: "luca",
        reason: String(payload.reason ?? "Decided in the demo"),
      });
      for (const action of BASE_ACTIONS) {
        if (action.command === "decide_proposal" && Number(action.payload.proposal_id) === id) {
          settleAction(action, status === "accepted" ? "executed" : "dismissed");
        }
      }
      return { ok: true, data: note, reasons: [] };
    }
    case "bridge_action_decide": {
      const id = Number(payload.action_id);
      const action = BASE_ACTIONS.find((a) => a.id === id);
      const confirmed = payload.decision === "confirm";
      if (action) {
        settleAction(action, confirmed ? "executed" : "dismissed");
        // Run the modelled command so the rest of the demo dataset stays consistent.
        if (confirmed) demoCommand(action.command, action.payload);
      }
      return { ok: true, data: note, reasons: [] };
    }
    case "bridge_say": {
      const conversationId = Number(payload.conversation_id ?? 1) || 1;
      const text = String(payload.text ?? "");
      const messages = state.bridgeMessages.get(conversationId) ?? [];
      const ts = Date.now();
      messages.push({ id: ++state.messageId, conversation_id: conversationId, author: "luca", kind: "text", text, ts: iso(ts), context: null, refs: [], action: null });
      messages.push({
        id: ++state.messageId,
        conversation_id: conversationId,
        author: "bridge",
        kind: "text",
        text: "This is a static demo: I reply from the synthetic dataset. Portfolio, orders and proposals are examples and no operation is sent to a broker.",
        ts: iso(ts + 1_000),
        context: null,
        refs: [],
        action: null,
      });
      state.bridgeMessages.set(conversationId, messages);
      return { ok: true, data: { ...note, conversation_id: conversationId, message_id: state.messageId }, reasons: [] };
    }
    case "mark_briefing_seen":
      state.briefingSeen = String(payload.ts ?? iso(Date.now()));
      return { ok: true, data: note, reasons: [] };
    case "say":
      return { ok: true, data: { ...note, message_id: ++state.messageId }, reasons: [] };
    default:
      // A demo never claims to have executed something it does not model.
      return { ok: true, data: { demo: true, applied: name, simulated: true }, reasons: [] };
  }
}
