/** The Pi runtime: runs an agent with Pi inside this process (ADR 0010). Pi gets only the tools of the run. */

import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, ToolCall as PiToolCall } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { z } from "zod";
import { errorText, logger } from "../log.ts";
import { closestEffort, providerEfforts } from "./effort.ts";
import { HarnessError, ProviderError, RunCancelled } from "./types.ts";
import type {
  AgentHarness,
  AgentSpec,
  ChatMessage,
  ModelReply,
  RunOptions,
  RunResult,
  RunSummary,
  RuntimeOptions,
  ToolSpec,
} from "./types.ts";

const log = logger("agents.harness");

const PI_VERSION: string = createRequire(import.meta.url)("@earendil-works/pi-agent-core/package.json").version;
const NOT_RUN = "Error: the run was interrupted before this tool ran";

/** What a run has produced so far: each reply with the results of its tools, by tool call id. */
type Progress = { replies: ModelReply[]; results: Map<string, string>[] };

/** The harness of one account. */
export function createPiHarness(settings: RuntimeOptions): AgentHarness {
  const { env, onRun, replyTimeoutMs, requestTimeoutMs, maxRetries } = settings;
  const closed = new AbortController();
  const efforts = new Map<string, string[]>(); // "endpoint model" -> declared levels

  /** Lets the model use its tools until it stops, filling `progress`; throws on cancel, timeout or model errors. */
  async function converse(
    agent: AgentSpec,
    messages: ChatMessage[],
    tools: ToolSpec[],
    options: RunOptions,
    progress: Progress,
    runId: string,
  ): Promise<void> {
    const { replies, results } = progress;
    const apiKey = env[agent.apiKeyEnv] || "not-set"; // local endpoints accept any key
    const signal = options.signal ? AbortSignal.any([closed.signal, options.signal]) : closed.signal;

    /** Logs that the run failed and builds the error to throw, with the API key hidden and the transcript attached. */
    function failure(Kind: typeof HarnessError, text: string): HarnessError {
      const safe = text.replaceAll(apiKey, "***");
      log.warning(`Run ${runId} of ${agent.name} failed: ${safe}`);
      return new Kind(safe, transcript(progress));
    }
    /** The error for a run that was cancelled. */
    const cancelled = () => failure(RunCancelled, "Run cancelled");

    if (signal.aborted) throw cancelled();
    const endpoint = agent.endpoint.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    if (!endpoint || !agent.model) {
      throw new HarnessError(`No LLM endpoint or model configured for ${agent.name}: choose them in Settings`);
    }
    const key = `${endpoint} ${agent.model}`;
    let levels = efforts.get(key);
    if (!levels) {
      levels = await providerEfforts(endpoint, apiKey, agent.model, signal);
      if (signal.aborted) throw cancelled();
      efforts.set(key, levels);
    }

    let httpStatus: number | null = null;
    let reportedCost: number | null = null;
    let replyStarted = 0;
    let replyTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    // An error of the caller's callbacks: it stops the run and is thrown as it is.
    let crash: { error: unknown } | undefined;

    /** Sends one request to the model, without our token limit, and starts the reply timer. */
    const callModel: StreamFn = (model, context, streamOptions) => {
      httpStatus = null;
      reportedCost = null;
      replyStarted = performance.now();
      replyTimer = setTimeout(() => {
        timedOut = true;
        pi.abort();
      }, replyTimeoutMs);
      return streamSimple(model as Model<"openai-completions">, context, {
        ...streamOptions,
        timeoutMs: requestTimeoutMs,
        maxRetries,
        maxRetryDelayMs: 20_000,
        cacheRetention: "short", // when unset, Pi reads it from an environment variable
        fetch: ownHeaders(apiKey),
        // Pi always sends a limit on the answer; AI Fund does not know the model's one and leaves it to the provider.
        onPayload: (payload) => {
          const { max_tokens, max_completion_tokens, ...rest } = payload as Record<string, unknown>;
          return rest;
        },
        onResponse: (response) => {
          httpStatus = response.status;
        },
        // Pi alone reads the cost of OpenRouter only.
        onProviderStreamEvent: (chunk) => {
          reportedCost = (chunk as { usage?: { cost?: number } } | null)?.usage?.cost ?? reportedCost;
        },
      });
    };

    /** Remembers the first unexpected error and stops the agent, so it can be thrown afterwards. */
    function crashWith(error: unknown): void {
      crash ??= { error };
      pi.abort();
    }

    const piTools: AgentTool[] = tools.map((tool) => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: z.toJSONSchema(tool.input, { io: "input" }) as AgentTool["parameters"],
      execute: async (id, args) => {
        try {
          const text = await options.runTool({ id, name: tool.name, args: args as Record<string, unknown> });
          results.at(-1)?.set(id, text);
          return { content: [{ type: "text", text }], details: {} };
        } catch (error) {
          crashWith(error);
          throw error;
        }
      },
    }));

    const pi: Agent = new Agent({
      initialState: {
        systemPrompt: agent.systemPrompt,
        model: piModel(agent.model, endpoint, closestEffort(agent.effort, levels)),
        thinkingLevel: "medium", // thinkingLevelMap turns it into the chosen effort
        tools: piTools,
        messages: piMessages(messages),
      },
      streamFn: callModel,
      getApiKey: () => apiKey,
      identity: { attribution: null }, // do not name the application to the provider
      toolExecution: "sequential",
      finishTurn: async ({ message, toolResults }) => {
        if (message.stopReason === "error" || message.stopReason === "aborted" || toolResults.length === 0) return;
        try {
          if (!pi.signal?.aborted && replies.length < options.maxReplies && (options.keepGoing?.() ?? true)) return;
        } catch (error) {
          crashWith(error);
        }
        return { action: "end" };
      },
    });

    pi.subscribe((event) => {
      if (event.type !== "message_end") return;
      const message = event.message;
      if (message.role === "toolResult") {
        // Pi answers by itself when the arguments are invalid or the tool does not exist.
        const done = results.at(-1);
        if (!pi.signal?.aborted && !done?.has(message.toolCallId)) {
          done?.set(message.toolCallId, textOf(message.content));
        }
        return;
      }
      if (message.role !== "assistant") return;
      clearTimeout(replyTimer);
      if (message.stopReason === "error" || message.stopReason === "aborted") return;
      const { input, cacheRead, cacheWrite, output } = message.usage;
      const reply: ModelReply = {
        content: textOf(message.content),
        tool_calls: message.content
          .filter((part) => part.type === "toolCall")
          .map((call) => ({ id: call.id, name: call.name, args: call.arguments })),
        usage: { prompt_tokens: input + cacheRead + cacheWrite, completion_tokens: output, cost: reportedCost },
        duration_ms: Math.round(performance.now() - replyStarted),
      };
      replies.push(reply);
      results.push(new Map());
      try {
        options.onReply?.(reply);
      } catch (error) {
        crashWith(error);
      }
    });

    /** Stops the agent. */
    const abort = () => pi.abort();
    try {
      const running = pi.continue(); // the abort signal of the run exists from this call on
      signal.addEventListener("abort", abort, { once: true });
      await running;
    } catch (error) {
      throw failure(ProviderError, errorText(error));
    } finally {
      clearTimeout(replyTimer);
      signal.removeEventListener("abort", abort);
    }

    if (crash) throw crash.error;
    if (signal.aborted) throw cancelled();
    if (timedOut) throw failure(HarnessError, "Pi did not answer in time");
    if (pi.state.errorMessage) {
      const error = failure(ProviderError, pi.state.errorMessage) as ProviderError;
      error.status = httpStatus;
      throw error;
    }
  }

  /** Hands the summary of a finished run to `onRun`; a failure there is only logged. */
  function record(run: RunSummary): void {
    try {
      onRun?.(run);
    } catch (error) {
      // The agent's work is done and valid: losing its summary must not cancel it.
      log.error(`Run ${run.run_id} not recorded`, error);
    }
  }

  return {
    /** Runs one agent and returns its final answer; the run summary is recorded even when it throws. */
    async run(agent, messages, tools, options): Promise<RunResult> {
      const runId = randomUUID().replaceAll("-", "");
      const progress: Progress = { replies: [], results: [] };
      const started = performance.now();
      let status = "ok";
      let failureText: string | null = null;
      try {
        await converse(agent, messages, tools, options, progress, runId);
        const last = progress.replies.at(-1);
        return {
          run_id: runId,
          content: last?.content ?? "",
          finished: !last?.tool_calls.length,
          messages: transcript(progress),
        };
      } catch (error) {
        status = error instanceof Error ? error.constructor.name : "Error";
        failureText = errorText(error);
        throw error;
      } finally {
        const usage = progress.replies.map((reply) => reply.usage);
        const costs = usage.map((one) => one.cost).filter((cost) => cost !== null);
        record({
          ...options.labels,
          run_id: runId,
          agent: agent.name,
          model: agent.model,
          harness: "pi",
          harness_version: PI_VERSION,
          status,
          error: failureText,
          replies: usage.length,
          prompt_tokens: usage.reduce((sum, one) => sum + one.prompt_tokens, 0),
          completion_tokens: usage.reduce((sum, one) => sum + one.completion_tokens, 0),
          cost: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null,
          duration_ms: Math.round(performance.now() - started),
        });
      }
    },
    close: () => closed.abort(),
  };
}

/** Send only our headers: the OpenAI library under Pi adds others taken from `OPENAI_*` environment variables. */
function ownHeaders(apiKey: string): typeof fetch {
  return (url, init) =>
    fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": new Headers(init?.headers).get("user-agent") ?? "ai-fund",
      },
    });
}

/** The description of the model that the Pi library needs. */
function piModel(id: string, baseUrl: string, effort: string): Model<"openai-completions"> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "ai-fund",
    baseUrl,
    reasoning: true,
    thinkingLevelMap: { medium: effort },
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0, // 0 = unknown: the provider applies its own limits
    maxTokens: 0,
    compat: { supportsStore: false, supportsDeveloperRole: false },
  };
}

/** The text parts of a model message joined into one string. */
function textOf(content: { type: string; text?: string }[]): string {
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The run as chat messages: each reply followed by the result of each of its tools. */
function transcript({ replies, results }: Progress): ChatMessage[] {
  return replies.flatMap((reply, index) => {
    const calls = reply.tool_calls.length ? reply.tool_calls : null;
    const answers = reply.tool_calls.map((call): ChatMessage => {
      const content = results[index]?.get(call.id) ?? NOT_RUN;
      return { role: "tool", name: call.name, tool_call_id: call.id, content };
    });
    return [{ role: "assistant", content: reply.content, tool_calls: calls }, ...answers];
  });
}

/**
 * Translate the chat into Pi's format. Pi has no author names and one system prompt only, so the author becomes a
 * prefix: `[risk_analyst] text`, `[system] text`.
 */
function piMessages(messages: ChatMessage[]): AgentMessage[] {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const converted: AgentMessage[] = messages.map((message): AgentMessage => {
    const text = message.content ? [{ type: "text" as const, text: message.content }] : [];
    if (message.role === "assistant") {
      const calls = (message.tool_calls ?? []).map((call) => ({
        type: "toolCall" as const,
        id: call.id,
        name: call.name,
        arguments: call.args as PiToolCall["arguments"], // read from JSON, so it is JSON
      }));
      const content: AssistantMessage["content"] = [...text, ...calls];
      return {
        role: "assistant",
        content,
        api: "openai-completions",
        provider: "ai-fund",
        model: "",
        usage: { ...zero, cost: { ...zero, total: 0 } },
        stopReason: calls.length ? "toolUse" : "stop",
        timestamp: 0,
      };
    }
    if (message.role === "tool") {
      return {
        role: "toolResult",
        toolCallId: message.tool_call_id ?? "",
        toolName: message.name ?? "",
        content: text,
        isError: false,
        timestamp: 0,
      };
    }
    const author = message.role === "system" ? "system" : message.name;
    const prefix = author ? `[${author}] ` : "";
    return { role: "user", content: prefix + (message.content ?? ""), timestamp: 0 };
  });
  const last = converted.at(-1);
  if (!last || last.role === "assistant") {
    // A model answers a message, not itself.
    converted.push({ role: "user", content: "[system] Continue.", timestamp: 0 });
  }
  return converted;
}
