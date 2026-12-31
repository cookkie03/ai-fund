/** The data, message, watchlist and analysis tools, and the record every call leaves. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getChat, listMessages } from "../../src/storage/office/agents.ts";
import { getCycle, getScheduledTask, openCycle } from "../../src/storage/office/cycles.ts";
import { insertOrder } from "../../src/storage/office/orders.ts";
import { getTickerState } from "../../src/storage/office/tickers.ts";
import type { NewEvent } from "../../src/storage/office-db.ts";
import { toolsFor } from "../../src/tools/environment.ts";
import { call, setup } from "./fakes.ts";
import { executeTool } from "../../src/agents/types.ts";

/** Records the events written from now on. */
function events(db: ReturnType<typeof setup>["db"]): NewEvent[] {
  const seen: NewEvent[] = [];
  db.eventLog = { append: (event) => seen.push(event) };
  return seen;
}

test("read_portfolio returns the account and positions of the broker", async () => {
  const { context } = setup();
  const answer = await call(context, "technical_analyst", "read_portfolio");
  assert.equal(answer.account.equity, 100_000);
  assert.deepEqual(answer.positions.map((p: { symbol: string }) => p.symbol), ["AAPL"]);
});

test("a question to the Market Analyst about a ticker goes to its sector, and counts for the cycle", async () => {
  const { db, context } = setup();
  const cycleId = openCycle(db, { ticker: "AAPL" });
  const answer = await call(context, "technical_analyst", "send_message",
    { to_agent: "market_analyst", ticker_or_theme: "AAPL", text: "Tech outlook?" }, { cycleId });
  assert.deepEqual([answer.status, answer.topic], ["delivered", "Technology"]);
  assert.equal(getChat(db, answer.chat_id)!.agent, "market_analyst");
  assert.deepEqual(listMessages(db, answer.chat_id).map((m) => [m.author, m.text]), [["technical_analyst", "Tech outlook?"]]);
  assert.equal(JSON.parse(getCycle(db, cycleId)!.budget_used_json).messages, 1);
});

test("send_message reads pm as portfolio_manager and refuses an unknown recipient", async () => {
  const { db, context } = setup();
  /** Sends a message from the technical analyst to an agent. */
  const send = (to_agent: string) =>
    call(context, "technical_analyst", "send_message", { to_agent, ticker_or_theme: "AAPL", text: "x" });
  assert.equal(getChat(db, (await send("pm")).chat_id)!.agent, "portfolio_manager");
  await assert.rejects(send("banana_agent"), /unknown recipient/);
});

test("write_analysis versions the dossier and saves state and dossier together", async () => {
  const { db, context } = setup();
  /** Writes a technical analysis. */
  const write = (section_text: string) => call(context, "technical_analyst", "write_analysis", { ticker: "AAPL", section_text });
  db.eventLog = {
    append: (event) => {
      if (event.type === "dossier.updated") throw new Error("event log full");
    },
  };
  await assert.rejects(write("Bull"), /event log full/);
  assert.equal(getTickerState(db, "AAPL"), null);

  const seen = events(db);
  await write("First analysis");
  await write("Revised analysis");
  const versions = db.all<{ version: number; document_json: string }>("SELECT * FROM dossier_versions ORDER BY version");
  assert.deepEqual(versions.map((v) => JSON.parse(v.document_json).desks[0].text), ["First analysis", "Revised analysis"]);
  assert.equal(seen.filter((event) => event.type === "dossier.updated").length, 2);
  const state = JSON.parse(getTickerState(db, "AAPL")!.state_json);
  assert.equal(state.analyses.technical_analyst, "Revised analysis");
});

test("suggest refuses an unknown direction and a conviction out of range", async () => {
  const { context } = setup();
  /** Sends a buy or sell suggestion. */
  const suggest = (direction: string, conviction: number) =>
    call(context, "technical_analyst", "suggest", { ticker: "AAPL", direction, conviction });
  await assert.rejects(suggest("fly", 0.5));
  await assert.rejects(suggest("buy", 1.5));
});

test("the data tools answer from the market data", async () => {
  const { context } = setup();
  const answers: [string, string, object][] = [
    ["market_analyst", "macro", { series_id: "CPI" }],
    ["market_analyst", "news_by_theme", { theme: "technology" }],
    ["market_analyst", "econ_calendar", {}],
    ["market_analyst", "sector_perf", {}],
    ["sentiment_analyst", "news_by_ticker", { ticker: "AAPL" }],
    ["sentiment_analyst", "ratings", { ticker: "AAPL" }],
    ["sentiment_analyst", "insiders", { ticker: "AAPL" }],
    ["fundamental_analyst", "earnings_dates", { ticker: "AAPL" }],
    ["technical_analyst", "ohlcv", { ticker: "AAPL" }],
  ];
  for (const [agent, name, args] of answers) assert.ok((await call(context, agent, name, args)).length > 0, name);
  assert.equal((await call(context, "fundamental_analyst", "financials", { ticker: "AAPL" })).revenue, 1_000_000);
  assert.equal((await call(context, "fundamental_analyst", "ratios", { ticker: "AAPL" })).pe, 25);
});

test("a news vendor error reaches the agent instead of an empty list", async () => {
  const { marketData, context } = setup();
  marketData.news = async () => {
    throw new Error("news vendor down");
  };
  await assert.rejects(call(context, "sentiment_analyst", "news_by_ticker", { ticker: "ZZZZ" }), /news vendor down/);
  await assert.rejects(call(context, "market_analyst", "news_by_theme", { theme: "nothing" }), /news vendor down/);
});

test("ohlcv and indicators follow the office bar size", async () => {
  const { marketData, context } = setup({ barTimeframe: "5m" });
  const intervals: (string | undefined)[] = [];
  const read = marketData.ohlcv;
  marketData.ohlcv = (symbol, interval, limit) => (intervals.push(interval), read(symbol, interval, limit));
  await call(context, "technical_analyst", "ohlcv", { ticker: "AAPL" });
  const values = await call(context, "technical_analyst", "indicators", { ticker: "AAPL" });
  await call(context, "technical_analyst", "ohlcv", { ticker: "AAPL", interval: "1d" });
  assert.deepEqual(intervals, ["5m", "5m", "1d"]);
  for (const key of ["sma20", "ema20", "rsi14", "atr14"]) assert.equal(typeof values[key], "number", key);
  assert.equal(typeof values.pivot.pivot, "number");
  await assert.rejects(call(context, "technical_analyst", "ohlcv", { ticker: "AAPL", interval: "1wk" }));
});

test("the Market Analyst schedules a task and sets a sector view", async () => {
  const { db, context } = setup();
  const task = await call(context, "market_analyst", "schedule_task",
    { chat: "Technology", when: "2026-06-03T10:00:00+00:00", reason: "CPI review" });
  assert.deepEqual([task.status, task.when], ["scheduled", "2026-06-03T10:00:00Z"]);
  assert.equal(getScheduledTask(db, task.task_id)!.agent, "market_analyst");

  const view = await call(context, "market_analyst", "set_sector_view", { sector: "Technology", view: "Strong" });
  assert.deepEqual([view.status, view.tickers], ["updated", ["AAPL"]]);
  assert.equal(JSON.parse(getTickerState(db, "AAPL")!.state_json).sector_view, "Strong");
});

test("portfolio_risk measures exposure and lists the stops it cannot read", async () => {
  const { db, context } = setup();
  /** Adds a test order. */
  const order = (draft: object | string, clientOrderId: string) => insertOrder(db, {
    ticker: "AAPL", side: "buy", draft, draftHash: "h", approvalStatus: "auto", clientOrderId, status: "submitted",
  });
  order({ stop: "130" }, "c-1");
  /** Calls the risk analyst's portfolio risk tool. */
  const risk = () => call(context, "risk_analyst", "portfolio_risk");
  const first = await risk();
  assert.deepEqual([first.equity, first.cash, first.open_positions_count], [100_000, 50_000, 1]);
  assert.deepEqual([first.sector_exposures.Technology, first.open_risk, first.correlations.AAPL.AAPL], [7500, 500, 1]);
  order("{not json", "c-2");
  assert.deepEqual((await risk()).open_risk_unknown, ["AAPL"]);
});

test("the watchlist needs a reason, and 'set' keeps held tickers", async () => {
  const { db, context } = setup();
  /** Calls a tool as the Portfolio Manager. */
  const pm = (name: string, args: object = {}) => call(context, "pm", name, args);
  /** The tickers on the watchlist. */
  const tickers = async () => (await pm("watchlist_get")).map((row: { ticker: string }) => row.ticker);
  await pm("watchlist_add", { ticker: "nvda", reason: "AI leader" });
  assert.deepEqual(await tickers(), ["NVDA"]);
  await pm("watchlist_remove", { ticker: "NVDA", reason: "Done" });
  assert.deepEqual(await tickers(), []);
  await assert.rejects(pm("watchlist_add", { ticker: "NVDA", reason: "" }));
  await assert.rejects(pm("watchlist_remove", { ticker: "NVDA", reason: "" }));

  await pm("watchlist_set", { action: "set", tickers: ["AAPL", "MSFT"] });
  const orderId = insertOrder(db, {
    ticker: "AAPL", side: "buy", draft: {}, draftHash: "h", approvalStatus: "auto", clientOrderId: "c", status: "filled",
  });
  db.run("INSERT INTO trades (ticker, entry_order_id, entry_price, qty, opened_ts) VALUES ('AAPL', ?, 1, 1, 'x')", orderId);
  await assert.rejects(pm("watchlist_set", { action: "set", tickers: ["TSLA"] }), /open position/);
  assert.deepEqual(await tickers(), ["AAPL", "MSFT"]);
});

test("every call leaves a row and the events tool.started and tool.finished", async () => {
  const { db, context } = setup();
  const seen = events(db);
  await call(context, "technical_analyst", "quote", { ticker: "AAPL" }, { chatId: 42 });
  const row = db.get("SELECT * FROM tool_calls WHERE tool = 'quote'")!;
  assert.deepEqual([row.agent, row.chat_id, row.error], ["technical_analyst", 42, null]);
  assert.deepEqual(JSON.parse(row.params_json), { ticker: "AAPL" });
  assert.deepEqual(seen.map((event) => event.type), ["tool.started", "tool.called", "tool.finished"]);
  assert.deepEqual(Object.keys(seen[0]!.payload as object), ["agent", "tool", "chat_id", "cycle_id", "params", "ts"]);
  assert.deepEqual(Object.keys(seen[2]!.payload as object),
    ["agent", "tool", "chat_id", "cycle_id", "duration_ms", "success", "error", "ts"]);
});

test("a failed call is recorded and the model reads the error; a failed log row breaks nothing", async () => {
  const { db, marketData, context } = setup();
  const seen = events(db);
  marketData.quote = async () => {
    throw new Error("vendor down");
  };
  const tools = toolsFor(context, "technical_analyst");
  const text = await executeTool(tools, { id: "1", name: "quote", args: { ticker: "AAPL" } });
  assert.equal(text, "Error: vendor down");
  assert.equal(db.get("SELECT error FROM tool_calls")!.error, "vendor down");
  assert.equal((seen.at(-1)!.payload as { success: boolean }).success, false);

  db.exec("DROP TABLE tool_calls");
  assert.ok((await call(context, "technical_analyst", "read_portfolio")).account);
});
