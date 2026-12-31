/** The agents at work: dossiers and proposals, cycles and chats, tool calls, costs and the inbox. */
import { appendMessage, getOrCreateChat, registerAgent, setAgentStatus } from "../../src/storage/office/agents.ts";
import { closeCycle, enqueueScheduledTask, openCycle } from "../../src/storage/office/cycles.ts";
import { logLlmCall, logToolCall } from "../../src/storage/office/logs.ts";
import { setTickerState, writeDossierSection } from "../../src/storage/office/tickers.ts";
import { addInbox, markInboxRead } from "../../src/storage/office/versions.ts";
import type { Seed } from "./index.ts";

// ticker, proposal status (none when absent), who decided, why
const DESKS: [string, ("pending" | "deferred" | "accepted" | "rejected")?, string?, string?][] = [
  ["AAPL"],
  ["MSFT", "pending"],
  ["AMD", "deferred", "portfolio_manager", "Review again after the next session"],
  ["LLY", "accepted", "portfolio_manager", "Within limits"],
  ["XOM", "rejected", "cockpit", "Not the moment"],
];

// ticker, minutes since it opened, minutes since it closed (open when absent), what was said
const CYCLES: [string, number, number | null, [string, string][]][] = [
  ["AAPL", 420, 360, [
    ["technical_analyst", "Breakout confirmed on the hourly bars."],
    ["risk_analyst", "Sector exposure within the limits."],
    ["portfolio_manager", "I keep the position, no increase."],
  ]],
  ["NVDA", 46, null, [
    ["market_analyst", "Inflows into semiconductors."],
    ["technical_analyst", "The support holds; limit entry proposed."],
  ]],
  ["AMD", 15, null, [["technical_analyst", "Bounce on support, weak signal."]]],
];

// agent, topic, what was said as [minutes ago, author, text]
const CHATS: [string, string, [number, string, string][]][] = [
  ["portfolio_manager", "direct", [
    [120, "Luca", "Today we favour semiconductors with a risk/reward above 2."],
    [115, "portfolio_manager", "Understood. The NVDA draft is ready."],
  ]],
  ["market_analyst", "macro", [
    [180, "market_analyst", "Inflation in line with consensus; yields stable."],
    [150, "Luca", "Watch the press conference."],
  ]],
  ["market_analyst", "semiconductors", [[240, "market_analyst", "Institutional flows above the 20-day average."]]],
];

// agent, tool, arguments, minutes ago, error
const TOOLS: [string, string, object, number, string?][] = [
  ["technical_analyst", "indicators", { ticker: "NVDA" }, 42],
  ["technical_analyst", "ohlcv", { ticker: "AMD", limit: 50 }, 14],
  ["market_analyst", "macro", { series: "CPI" }, 180],
  ["sentiment_analyst", "news_by_ticker", { ticker: "NVDA" }, 75, "429 Too Many Requests"],
];

// agent, status, ticker it works on
const AGENTS: [string, "working" | "waiting" | "idle", string?][] = [
  ["portfolio_manager", "working", "NVDA"],
  ["technical_analyst", "working", "AMD"],
  ["market_analyst", "waiting", "SEMICONDUCTORS"],
  ["risk_analyst", "waiting", "PORTFOLIO"],
  ["sentiment_analyst", "idle"],
  ["fundamental_analyst", "idle"],
];

/** The dossier of a ticker, written by its agent, and its proposal. */
function desk(
  { db, at }: Seed, [ticker, status, decidedBy, why]: (typeof DESKS)[number],
): void {
  const agent = `ticker:${ticker}`;
  // Only the newest proposal's dossier changed recently; the briefing lists every newer version.
  const written = status === "pending" ? 90 : 3000;
  registerAgent(db, { name: agent, role: "ticker_agent" });
  setAgentStatus(db, { agent, status: "idle", ts: at(60) });
  /** Writes one section of this dossier. */
  const write = (section: string, value: unknown, author = agent) =>
    writeDossierSection(db, { ticker, section, value, author, ts: at(written) });
  for (const analyst of ["technical_analyst", "fundamental_analyst"]) {
    write("desks", { agent: analyst, section: analyst, text: `${analyst} view on ${ticker}.` }, analyst);
  }
  write("thesis", { direction: "buy", conviction: 0.7, pro: ["Trend intact"], contro: ["Volatility"], author: agent });
  write("status", status ? "proposed" : "monitoring");
  write("notes", { text: "Check the operating margin." }, "user");
  write("lessons", { text: "Wait for volume confirmation.", exit_reason: "sl" });
  if (!status) return;
  db.run(
    "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, decided_ts, " +
      "decided_by, decision_reason) VALUES (?, ?, ?, 'buy', 0.7, ?, 'The analysts agree on a small entry.', ?, ?, ?)",
    ticker, agent, status, at(90), decidedBy && at(80), decidedBy, why,
  );
}

/** The state the analysts left on the two tickers with a position or an order. */
function tickerStates({ db, at }: Seed): void {
  for (const [ticker, action] of [["AAPL", "hold"], ["NVDA", "buy"]] as const) {
    setTickerState(db, {
      ticker, updatedTs: at(40),
      state: {
        ticker,
        analyses: { technical_analyst: "Price above its averages.", risk_analyst: "Exposure within the limits." },
        suggestions: { technical_analyst: { direction: action, conviction: 0.7 } },
        coefficients: { k_entry: 0.3, risk_fraction: 0.008, k_stop: 1.8, k_tp: 3.2 },
        decision: { action, reason: "In line with the thesis.", status: "accepted", decided_ts: at(40) },
      },
    });
  }
}

/** Writes what the Office, Decisions and Inbox pages show. */
export function seedOffice(seed: Seed): void {
  const { db, at } = seed;
  for (const row of DESKS) desk(seed, row);
  tickerStates(seed);

  const cycles = CYCLES.map(([ticker, opened, closed, said]) => {
    const cycleId = openCycle(db, { ticker, openedTs: at(opened), budgetUsed: { messages: said.length } });
    said.forEach(([author, text], index) => {
      const chatId = getOrCreateChat(db, author, ticker);
      appendMessage(db, { chatId, author, text, cycleId, ts: at(opened - 3 * index) });
    });
    if (closed !== null) closeCycle(db, { cycleId, outcome: "hold", closedTs: at(closed) });
    return cycleId;
  });
  for (const [agent, topic, said] of CHATS) {
    const chatId = getOrCreateChat(db, agent, topic);
    for (const [minutes, author, text] of said) appendMessage(db, { chatId, author, text, ts: at(minutes) });
  }
  for (const [agent, tool, params, minutes, error] of TOOLS) {
    const chatId = getOrCreateChat(db, agent, String(Object.values(params)[0]));
    const cycleId = cycles[1];
    const call = { agent, tool, params, error, chatId, cycleId, result: { ok: !error } };
    logToolCall(db, { ...call, ts: at(minutes), durationMs: 90 });
  }
  for (const [agent, status, ticker] of AGENTS) {
    const currentTask = ticker ? { type: "task", ticker, description: `Looking at ${ticker}` } : null;
    setAgentStatus(db, { agent, status, currentTask, ts: at(40) });
    for (let days = 0; days < 8; days++) {
      logLlmCall(db, {
        agent, model: "scripted", tokensIn: 2000 + days * 100, tokensOut: 300, cost: 0.05, durationMs: 1200,
        ts: at(days * 1440),
      });
    }
  }

  enqueueScheduledTask(db, {
    agent: "portfolio_manager", chat: "AAPL", whenTs: at(-2880), source: "agent", reason: "Next check on AAPL",
    data: { ticker: "AAPL" },
  });
  addInbox(db, { kind: "approval", text: "NVDA: buy order awaiting approval.", ts: at(38) });
  addInbox(db, { kind: "alert", text: "Price alert: NVDA touched its resistance.", ts: at(120) });
  addInbox(db, { kind: "error", text: "Tool call failed: news_by_ticker, 429 Too Many Requests", ts: at(75) });
  addInbox(db, { kind: "risk", text: "JPM: order rejected by the Risk Gate.", ts: at(1620) });
  markInboxRead(db, addInbox(db, { kind: "info", text: "Broker reconciliation completed.", ts: at(300) }));
}
