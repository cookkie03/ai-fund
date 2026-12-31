/** The scripted harness of the tests and of the demo cockpit. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptedBridge, scriptedHarness } from "../../src/agents/scripted-harness.ts";
import { agentSpec, HarnessError } from "../../src/agents/types.ts";
import type { ChatMessage } from "../../src/agents/types.ts";

/** A test agent with this name. */
const agent = (name: string) => agentSpec({ name, role: name, model: "m", endpoint: "e" });
const CALL = { id: "1", name: "search", args: { query: "x" } };
const RUN = { maxReplies: 5, runTool: (call: { name: string }) => `result of ${call.name}` };

test("plays a list, runs the tools and records what each agent was given", async () => {
  const harness = scriptedHarness([{ tool_calls: [CALL], done: false }, { content: "Accept" }]);
  const result = await harness.run(agent("pm"), [{ role: "user", content: "AAPL?" }], [], RUN);
  assert.deepEqual([result.content, result.finished], ["Accept", true]);
  assert.deepEqual(result.messages.map((m) => m.role), ["assistant", "tool", "assistant"]);
  assert.deepEqual(harness.callsFor("pm").map((c) => [c.turn, c.messages.length]), [[0, 1], [1, 3]]);
  assert.equal(harness.callsFor("other").length, 0);
  assert.equal((await harness.run(agent("pm"), [], [], RUN)).content, "OK"); // the list is over
});

test("a failing step is a HarnessError that keeps the work done; keepGoing stops the run", async () => {
  const step = { tool_calls: [CALL], done: false };
  const failing = scriptedHarness([step, new Error("provider down")]);
  await assert.rejects(failing.run(agent("pm"), [], [], RUN), (error: HarnessError) => {
    assert.ok(error instanceof HarnessError);
    assert.deepEqual([error.message, error.messages.length], ["provider down", 2]);
    return true;
  });
  const stopped = await scriptedHarness([step]).run(agent("pm"), [], [], { ...RUN, keepGoing: () => false });
  assert.equal(stopped.finished, false);
});

test("the scripted Bridge picks a tool from the words of the user, then answers", async () => {
  const cases: [string, string, RegExp][] = [
    ["Sell AAPL", "propose_action", /AAPL position/],
    ["Ask the analyst", "message_agent", /Technical Analyst/],
    ["My watchlist", "add_watchlist", /TSLA/],
    ["Check the portfolio", "read_portfolio", /portfolio/],
  ];
  for (const [text, tool, answer] of cases) {
    const bridge = scriptedBridge();
    const chat: ChatMessage[] = [{ role: "user", content: text }];
    const result = await bridge.run(agent("bridge"), chat, [], RUN);
    assert.equal(result.messages[0]?.tool_calls?.[0]?.name, tool);
    assert.match(result.content, answer);
    const after: ChatMessage[] = [...chat, { role: "system", content: "Action executed successfully." }];
    assert.match((await bridge.run(agent("bridge"), after, [], RUN)).content, /verified/);
  }
});
