/** Which role has which tool, and who may write coefficients, theses, proposals and decisions. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPrompt } from "../../src/prompts/loader.ts";
import { getTickerState } from "../../src/storage/office/tickers.ts";
import { toolsFor } from "../../src/tools/environment.ts";
import { call, setup } from "./fakes.ts";

const EVERYONE = ["read_state", "news_search", "economic_calendar", "earnings_calendar", "read_dossier", "read_portfolio"];
const NOT_SUBAGENT = ["watchlist_get", "watchlist_add", "watchlist_remove", "watchlist_set", "send_message"];
const ANALYST = ["write_analysis", "suggest", "set_coefficients"];

test("each role has exactly its tools", () => {
  const { context } = setup();
  const expected: Record<string, string[]> = {
    "ticker:AAPL": ["search_trades", "write_thesis", "submit_proposal"],
    portfolio_manager: ["search_trades", "read_proposals", "decide_proposal", "read_draft", "schedule_next_check", "accept_order", "defer"],
    market_analyst: [...ANALYST, "macro", "news_by_theme", "econ_calendar", "sector_perf", "set_sector_view", "schedule_task"],
    sentiment_analyst: [...ANALYST, "news_by_ticker", "ratings", "insiders"],
    technical_analyst: [...ANALYST, "quote", "ohlcv", "indicators"],
    fundamental_analyst: [...ANALYST, "financials", "ratios", "earnings_dates"],
    risk_analyst: [...ANALYST, "portfolio_risk", "current_draft"],
  };
  for (const [agent, own] of Object.entries(expected)) {
    const names = toolsFor(context, agent).map((tool) => tool.name);
    assert.deepEqual(names.sort(), [...EVERYONE, ...NOT_SUBAGENT, ...own].sort(), agent);
  }
  assert.deepEqual(toolsFor(context, "subagent").map((tool) => tool.name), EVERYONE);
});

test("coefficients are set strictly by competence and bounds", async () => {
  const { db, context } = setup();
  /** Sets the coefficients of AAPL. */
  const set = (agent: string, args: object) => call(context, agent, "set_coefficients", { ticker: "AAPL", ...args });
  /** The stored coefficients of AAPL. */
  const stored = () => JSON.parse(getTickerState(db, "AAPL")!.state_json).coefficients;

  await set("risk_analyst", { k_entry: 0.5, risk_fraction: 0.01 });
  await set("technical_analyst", { k_stop: 2.0, k_tp: 3.5, k_trail_act: 1.5, k_trail: 1.0 });
  const before = { k_entry: 0.5, risk_fraction: 0.01, k_stop: 2, k_tp: 3.5, k_trail_act: 1.5, k_trail: 1 };
  assert.deepEqual(stored(), before);

  const refused: [string, object, RegExp][] = [
    ["risk_analyst", { k_stop: 2.5 }, /risk_analyst may only set k_entry/],
    ["technical_analyst", { k_entry: 0.2 }, /technical_analyst may only set/],
    ["sentiment_analyst", { k_stop: 2 }, /not authorized to set coefficients/],
    ["market_analyst", { k_entry: 0.2 }, /not authorized to set coefficients/],
    ["risk_analyst", {}, /Must provide k_entry or risk_fraction/],
    ["technical_analyst", {}, /at least one technical coefficient/],
    ["risk_analyst", { risk_fraction: -0.05 }, /out of bounds/],
    ["risk_analyst", { risk_fraction: 0 }, /out of bounds/],
    ["risk_analyst", { risk_fraction: 1.1 }, /out of bounds/],
    ["risk_analyst", { k_entry: -0.1 }, /out of bounds/],
    ["risk_analyst", { k_entry: 10.1 }, /out of bounds/],
    ["technical_analyst", { k_stop: 0 }, /out of bounds/],
    ["technical_analyst", { k_tp: 50.1 }, /out of bounds/],
    ["technical_analyst", { k_trail: 20.1 }, /out of bounds/],
    ["technical_analyst", { k_trail_act: 0 }, /out of bounds/],
  ];
  for (const [agent, args, message] of refused) await assert.rejects(set(agent, args), message, agent);
  assert.deepEqual(stored(), before);
});

test("a ticker agent writes only its own ticker", async () => {
  const { db, context } = setup();
  const args = { ticker: "AAPL", direction: "buy", conviction: 0.8, pro: ["Margins"], contro: ["Valuation"] };
  await call(context, "ticker:AAPL", "write_thesis", args);
  const dossier = await call(context, "ticker:AAPL", "read_dossier", { ticker: "aapl" });
  assert.deepEqual([dossier.thesis.pro, dossier.thesis.author], [["Margins"], "ticker:AAPL"]);
  await assert.rejects(call(context, "ticker:AAPL", "write_thesis", { ...args, ticker: "MSFT" }), /own ticker/);
  await assert.rejects(
    call(context, "ticker:AAPL", "submit_proposal", { ticker: "MSFT", direction: "hold", conviction: 0.5, reason: "x" }),
    /own ticker/,
  );
  await assert.rejects(
    call(context, "ticker:AAPL", "send_message", { to_agent: "pm", ticker_or_theme: "MSFT", text: "x" }),
    /another ticker/,
  );
  assert.equal(db.all("SELECT * FROM proposals").length, 0);
});

test("a prompt names only tools its agent has", () => {
  const { context } = setup();
  // Not the ticker agent: its prompt names `read_proposals` to say when it may quote a decision.
  const agents = ["portfolio_manager", "market_analyst", "sentiment_analyst",
    "technical_analyst", "fundamental_analyst", "risk_analyst", "subagent"];
  const offered = new Map(agents.map((agent) => [agent, new Set(toolsFor(context, agent).map((tool) => tool.name))]));
  const all = new Set([...offered.values()].flatMap((names) => [...names]));
  for (const [agent, names] of offered) {
    const { text } = loadPrompt(agent);
    for (const tool of all) {
      if (new RegExp(`\\b${tool}\\b`).test(text)) assert.ok(names.has(tool), `${agent} has no tool ${tool}`);
    }
  }
});
