/** Each run goes to the runtime named by the agent. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentRuntimes } from "../../src/agents/runtimes.ts";
import { agentSpec, RunCancelled } from "../../src/agents/types.ts";
import { fakeLlmServer } from "./fake-llm-server.ts";

const OPTIONS = { env: {}, replyTimeoutMs: 20_000, requestTimeoutMs: 20_000, maxRetries: 0 };
const RUN = { maxReplies: 1, runTool: () => "" };

test("pi runs the agent, an unknown runtime is refused, close closes all", async () => {
  await using server = await fakeLlmServer([{ content: "ok" }]);
  const runtimes = createAgentRuntimes(OPTIONS);
  const agent = agentSpec({ name: "pm", role: "pm", model: "fake", endpoint: server.url });

  assert.equal((await runtimes.run(agent, [], [], RUN)).content, "ok");
  for (const runtime of ["opencode", "toString"]) {
    await assert.rejects(runtimes.run({ ...agent, runtime }, [], [], RUN), {
      name: "HarnessError",
      message: `Unknown runtime '${runtime}' for pm: the available ones are pi`,
    });
  }
  runtimes.close();
  await assert.rejects(runtimes.run(agent, [], [], RUN), RunCancelled);
});
