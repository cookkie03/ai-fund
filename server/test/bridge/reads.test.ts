/** The read tools give the model the real values of the office. */
import assert from "node:assert/strict";
import test from "node:test";

import { bridgeTools } from "../../src/bridge/tools.ts";
import { bridgeDesk } from "./desk.ts";

/** The tools of a desk that bought AAPL, and a way to call one. */
async function reader(env: Record<string, string> = {}) {
  const desk = bridgeDesk([], { env });
  await desk.buy();
  const tools = bridgeTools(desk.context, 1, {
    /** No summary is written in these tests. */
    writeSummary: async () => {},
    /** Nothing is proposed in these tests. */
    onProposed: () => {},
  });
  /** Calls a tool as a model would. */
  const read = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const tool = tools.find((candidate) => candidate.name === name)!;
    return tool.execute(tool.input.parse(args));
  };
  return { desk, read };
}

test("orders and trades carry real values", async () => {
  const { read } = await reader();
  const [order] = await read("read_orders");
  assert.deepEqual([order.action, order.ticker], ["buy", "AAPL"]);
  assert.ok(order.submitted_at);
  const [trade] = await read("read_trades");
  assert.deepEqual([trade.status, trade.ticker], ["open", "AAPL"]);
  assert.ok(await read("read_portfolio"));
});

test("indicators and prices are computed from the market data", async () => {
  const { read } = await reader();
  assert.ok(await read("read_indicators", { ticker: "AAPL" }));
  assert.ok((await read("read_prices_ohlcv", { ticker: "aapl" })).length);
});

test("a key never comes out of a tool or its record", async () => {
  const { desk, read } = await reader({ ALPACA_SECRET_KEY: "topsecret99" });
  await read("add_dossier_note", { ticker: "AAPL", text: "key topsecret99" });
  const notes = await read("read_dossier", { ticker: "AAPL" });
  assert.ok(!JSON.stringify(notes).includes("topsecret99"));
  const stored = desk.db.all("SELECT params_json, result_json FROM tool_calls");
  assert.ok(!JSON.stringify(stored).includes("topsecret99"));
});
