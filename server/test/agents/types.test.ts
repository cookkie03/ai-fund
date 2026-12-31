/** Agent defaults and the execution of a tool. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { agentSpec, executeTool } from "../../src/agents/types.ts";
import type { ToolSpec } from "../../src/agents/types.ts";

const AGENT = { name: "pm", role: "Portfolio Manager", model: "m", endpoint: "http://fake" };

test("the prompt hash is computed unless given", () => {
  assert.equal(agentSpec({ ...AGENT, systemPrompt: "You are the PM." }).promptHash.length, 64);
  assert.equal(agentSpec({ ...AGENT, systemPrompt: "Prompt", promptHash: "custom" }).promptHash, "custom");
  assert.deepEqual([agentSpec(AGENT).runtime, agentSpec(AGENT).promptHash], ["pi", ""]);
});

const Args = z.object({ query: z.string(), limit: z.number().default(5) });
let runs = 0;
const SEARCH: ToolSpec = {
  name: "search",
  description: "Search news",
  input: Args,
  execute: ({ query, limit }: z.infer<typeof Args>) => {
    runs++;
    if (query === "broken") throw new TypeError("inside the tool");
    return query === "long" ? "x".repeat(30_000) : `${query} (limit=${limit})`;
  },
};

/** Runs the search tool with these arguments. */
const call = (args: Record<string, unknown>, name = "search") => executeTool([SEARCH], { id: "1", name, args });

test("a tool gets checked arguments; its errors become text for the model", async () => {
  assert.equal(await call({ query: "AAPL" }), '"AAPL (limit=5)"');
  assert.match(await call({ limit: 10 }), /^Error: [^]*query/);
  assert.equal(await call({}, "bash"), "Error: unknown tool 'bash'");
  runs = 0;
  assert.equal(await call({ query: "broken" }), "Error: inside the tool");
  assert.equal(runs, 1);
  assert.equal((await call({ query: "long" })).length, 20_000);
});
