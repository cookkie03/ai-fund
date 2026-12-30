/** The Pi runtime end to end against a fake OpenAI-compatible server. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { createPiHarness } from "../../src/agents/harness.ts";
import { agentSpec, executeTool, HarnessError, ProviderError, RunCancelled } from "../../src/agents/types.ts";
import type { ModelReply, RunOptions, RunSummary, RuntimeOptions, ToolSpec } from "../../src/agents/types.ts";
import { fakeLlmServer } from "./fake-llm-server.ts";

const KEY = "sk-account-one";

const ADD: ToolSpec = {
  name: "add",
  description: "Add two numbers",
  input: z.object({ a: z.number().int(), b: z.number().int() }),
  execute: (args) => ({ sum: (args.a as number) + (args.b as number) }),
};

const ASK_ADD = {
  content: "Let me add",
  tool_calls: [{ id: "c1", name: "add", args: { a: 2, b: 3 } }],
  usage: { prompt_tokens: 100, completion_tokens: 7, cost: 0.002 },
};

const QUESTION = [{ role: "user" as const, content: "2+3?", name: "luca" }];

/** A harness with a test key and short timeouts. */
function harness(options: Partial<RuntimeOptions> = {}) {
  const limits = { replyTimeoutMs: 20_000, requestTimeoutMs: 20_000, maxRetries: 2 };
  return createPiHarness({ env: { LLM_API_KEY: KEY }, ...limits, ...options });
}

/** A test agent that talks to the given address. */
function spec(url: string) {
  const fields = { name: "risk_analyst", role: "risk_analyst", model: "fake", endpoint: url };
  return agentSpec({ ...fields, effort: "low", systemPrompt: "You add numbers." });
}

/** Runs the test agent with the `add` tool. */
function run(url: string, options: Partial<RunOptions> = {}, pi = harness(), messages = QUESTION) {
  const runTool = options.runTool ?? ((call) => executeTool([ADD], call));
  return pi.run(spec(url), messages, [ADD], { maxReplies: 5, ...options, runTool });
}

test("the agent uses a tool and answers", async () => {
  await using server = await fakeLlmServer([ASK_ADD, { content: "It is 5" }]);
  const replies: ModelReply[] = [];
  const result = await run(server.url, { onReply: (reply) => replies.push(reply) });

  assert.deepEqual([result.content, result.finished], ["It is 5", true]);
  assert.deepEqual(result.messages.map((m) => m.role), ["assistant", "tool", "assistant"]);
  assert.deepEqual(replies[0]?.usage, { prompt_tokens: 100, completion_tokens: 7, cost: 0.002 });
  assert.equal(replies[1]?.usage.cost, null); // not reported is not zero

  const [first, second] = server.requests;
  assert.equal(first.model, "fake");
  assert.equal(first.reasoning_effort, "low");
  assert.ok(!("max_tokens" in first) && !("max_completion_tokens" in first)); // no invented limit on the answer
  assert.ok(!("store" in first));
  assert.deepEqual(first.messages, [
    { role: "system", content: "You add numbers." },
    { role: "user", content: "[luca] 2+3?" },
  ]);
  assert.deepEqual(first.tools.map((t: any) => t.function.name), ["add"]); // and no shell or file tool
  assert.deepEqual(JSON.parse(second.messages.at(-1).content), { sum: 5 });
  assert.equal(server.headers[0]?.authorization, `Bearer ${KEY}`);
});

test("nothing is taken from the environment variables of the process", async () => {
  const names = { OPENAI_ORG_ID: "org-x", OPENAI_PROJECT_ID: "proj-x", OPENAI_CUSTOM_HEADERS: "x-leak: secret" };
  Object.assign(process.env, names, { PI_CACHE_RETENTION: "long", OPENAI_API_KEY: "sk-env" });
  try {
    await using server = await fakeLlmServer([{ content: "ok" }]);
    await run(server.url);
    const sent = server.headers[0] ?? {};
    assert.equal(sent.authorization, `Bearer ${KEY}`);
    for (const name of ["openai-organization", "openai-project", "x-leak", "http-referer", "x-openrouter-title"]) {
      assert.equal(sent[name], undefined, name);
    }
    assert.ok(!("prompt_cache_retention" in server.requests[0]));
  } finally {
    for (const name of [...Object.keys(names), "PI_CACHE_RETENTION", "OPENAI_API_KEY"]) delete process.env[name];
  }
});

test("the chat keeps authors, earlier tool calls, and never ends on the agent's own message", async () => {
  await using server = await fakeLlmServer([{ content: "ok" }]);
  await harness().run(
    spec(server.url),
    [
      { role: "system", content: "Cycle open" },
      { role: "assistant", content: "Adding", tool_calls: [{ id: "c0", name: "add", args: { a: 1, b: 1 } }] },
      { role: "tool", name: "add", tool_call_id: "c0", content: '{"sum":2}' },
      { role: "assistant", content: "It is 2" },
    ],
    [ADD],
    { maxReplies: 1, runTool: () => "" },
  );
  const sent = server.requests[0].messages;
  assert.deepEqual(sent.map((m: any) => m.role), ["system", "user", "assistant", "tool", "assistant", "user"]);
  assert.equal(sent[1].content, "[system] Cycle open");
  assert.equal(sent[2].tool_calls[0].function.name, "add");
  assert.equal(sent[3].tool_call_id, "c0");
  assert.equal(sent.at(-1).content, "[system] Continue.");
});

test("an unknown tool and invalid arguments never reach AI Fund, and the run goes on", async () => {
  const bad = {
    tool_calls: [
      { id: "x", name: "bash", args: { command: "ls" } },
      { id: "y", name: "add", args: { a: "two" } },
    ],
  };
  await using server = await fakeLlmServer([bad, { content: "sorry" }]);
  const executed: unknown[] = [];
  const result = await run(server.url, { runTool: (call) => (executed.push(call), "") });
  assert.deepEqual(executed, []);
  assert.match(result.messages[1]?.content ?? "", /bash/);
  assert.match(result.messages[2]?.content ?? "", /Validation failed/);
  assert.equal(result.content, "sorry");
});

test("AI Fund stops the run between replies", async () => {
  await using server = await fakeLlmServer([ASK_ADD, ASK_ADD, ASK_ADD]);
  assert.equal((await run(server.url, { keepGoing: () => false })).finished, false);
  assert.equal(server.requests.length, 1);
  await run(server.url, { maxReplies: 2 });
  assert.equal(server.requests.length, 3);
});

test("the effort is the closest level the provider declares", async () => {
  await using server = await fakeLlmServer([{ content: "ok" }], ["high", "medium"]);
  await run(server.url); // the agent is configured with "low"
  assert.equal(server.requests[0].reasoning_effort, "medium");
});

test("every run is recorded once, and a failed record does not break the run", async () => {
  const runs: RunSummary[] = [];
  const pi = harness({ onRun: (summary) => runs.push(summary) });
  await using server = await fakeLlmServer([ASK_ADD, { content: "5" }, 401, { content: "ok" }]);
  await run(server.url, { labels: { cycle_id: 7 } }, pi);
  await assert.rejects(run(server.url, { labels: { cycle_id: 8 } }, pi), ProviderError);

  const [good, bad] = runs;
  assert.ok(good && bad && runs.length === 2);
  assert.deepEqual([good.cycle_id, good.status, good.error, good.replies], [7, "ok", null, 2]);
  assert.deepEqual([good.prompt_tokens, good.completion_tokens, good.cost], [110, 12, 0.002]);
  assert.deepEqual([good.harness, good.harness_version], ["pi", "1.8.0"]);
  assert.deepEqual([bad.cycle_id, bad.status], [8, "ProviderError"]);
  assert.match(bad.error ?? "", /401/);
  assert.notEqual(good.run_id, bad.run_id);
  assert.ok(!JSON.stringify(runs).includes(KEY));

  const failing = harness({ onRun: () => assert.fail("database locked") });
  assert.equal((await run(server.url, {}, failing)).content, "ok");
});

test("an agent without endpoint says what to do", async () => {
  await assert.rejects(run(""), { name: "HarnessError", message: /choose them in Settings/ });
});

test("temporary provider errors are retried as many times as the options say", async () => {
  await using server = await fakeLlmServer([503, 429, { content: "ok" }, 503, { content: "ok" }]);
  assert.equal((await run(server.url)).content, "ok");
  await assert.rejects(run(server.url, {}, harness({ maxRetries: 0 })), { name: "ProviderError", status: 503 });
});

test("a provider refusal is a ProviderError with its status and without the key", async () => {
  await using server = await fakeLlmServer([401]);
  await assert.rejects(run(server.url), (error: ProviderError) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.status, 401);
    assert.ok(!error.message.includes(KEY));
    return true;
  });
});

test("the key is replaced with *** in error texts", async () => {
  await using server = await fakeLlmServer([500]);
  const pi = harness({ maxRetries: 0, env: { LLM_API_KEY: "500" } }); // "500" is also in the provider's error text
  await assert.rejects(run(server.url, {}, pi), (error: Error) => {
    assert.ok(!error.message.includes("500") && error.message.includes("***"), error.message);
    return true;
  });
});

test("a slow provider hits the time limit of one reply", async () => {
  await using server = await fakeLlmServer(["hang"]);
  const pi = harness({ replyTimeoutMs: 500 });
  await assert.rejects(run(server.url, {}, pi), { name: "HarnessError", message: "Pi did not answer in time" });
  await sleep(50);
  assert.equal(server.state.dropped, 1);
});

test("a slow tool does not count towards the time limit of a reply", async () => {
  await using server = await fakeLlmServer([ASK_ADD, { content: "5" }]);
  /** A tool that takes too long. */
  const runTool = async () => (await sleep(2_000), "5");
  assert.equal((await run(server.url, { runTool }, harness({ replyTimeoutMs: 1_500 }))).content, "5");
});

for (const how of ["signal", "close"] as const) {
  test(`cancelling by ${how} aborts the request in flight`, async () => {
    await using server = await fakeLlmServer(["hang"]);
    const pi = harness();
    const controller = new AbortController();
    const running = run(server.url, { signal: controller.signal }, pi);
    while (server.requests.length === 0) await sleep(10);
    if (how === "signal") controller.abort();
    else pi.close();
    await assert.rejects(running, RunCancelled);
    await sleep(50);
    assert.equal(server.state.dropped, 1);
    if (how === "close") await assert.rejects(run(server.url, {}, pi), RunCancelled);
    assert.equal(server.requests.length, 1);
  });
}

test("cancelled during a tool: its result is kept, the next tool did not run", async () => {
  const two = { tool_calls: [ASK_ADD.tool_calls[0]!, { id: "c2", name: "add", args: { a: 1, b: 1 } }] };
  await using server = await fakeLlmServer([two]);
  const controller = new AbortController();
  /** A tool during which the run gets cancelled. */
  const runTool = async () => (controller.abort(), await sleep(20), "done");
  await assert.rejects(run(server.url, { signal: controller.signal, runTool }), (error: RunCancelled) => {
    assert.deepEqual(
      error.messages.slice(1).map((m) => m.content),
      ["done", "Error: the run was interrupted before this tool ran"],
    );
    return true;
  });
  assert.equal(server.requests.length, 1);
});

test("a failed run is resumed from its messages without running a finished tool again", async () => {
  await using server = await fakeLlmServer([ASK_ADD, 401, { content: "It is 5" }]);
  let executed = 0;
  /** A tool runner that counts how many times it is called. */
  const runTool: RunOptions["runTool"] = (call) => (executed++, executeTool([ADD], call));
  const failed = await run(server.url, { runTool }).catch((error: unknown) => error);
  assert.ok(failed instanceof HarnessError);
  const result = await run(server.url, { runTool }, harness(), [...QUESTION, ...(failed.messages as typeof QUESTION)]);
  assert.equal(result.content, "It is 5");
  assert.equal(executed, 1);
  assert.deepEqual(JSON.parse(server.requests[2].messages.at(-1).content), { sum: 5 });
});

for (const callback of ["runTool", "onReply", "keepGoing"] as const) {
  test(`an error thrown by ${callback} stops the run and reaches the caller as it is`, async () => {
    await using server = await fakeLlmServer([ASK_ADD, ASK_ADD]);
    /** A tool runner that crashes. */
    const broken = () => {
      throw new TypeError("database is gone");
    };
    await assert.rejects(run(server.url, { [callback]: broken }), { name: "TypeError", message: "database is gone" });
    assert.equal(server.requests.length, 1);
  });
}

test("two accounts at once do not mix", async () => {
  await using first = await fakeLlmServer([{ content: "one" }]);
  await using second = await fakeLlmServer([{ content: "two" }]);
  /** Runs the agent with its own API key, putting the key also in the message. */
  const ask = (url: string, key: string) =>
    run(url, {}, harness({ env: { LLM_API_KEY: key } }), [{ role: "user", content: `I am ${key}`, name: "luca" }]);
  const [one, two] = await Promise.all([ask(first.url, "key-1"), ask(second.url, "key-2")]);
  assert.deepEqual([one.content, two.content], ["one", "two"]);
  assert.ok(!JSON.stringify([first.requests, first.headers]).includes("key-2"));
  assert.ok(!JSON.stringify([second.requests, second.headers]).includes("key-1"));
});
