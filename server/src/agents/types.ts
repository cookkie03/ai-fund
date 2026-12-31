/** Data shared by the agents, their tools and the runtimes: agent, tool, chat message, run and its errors. */

import { createHash } from "node:crypto";
import { z } from "zod";
import { errorText, logger } from "../log.ts";

const log = logger("agents.tools");

/** Longest tool result sent back to the model: a huge one would fill its context. */
const MAX_TOOL_RESULT_CHARS = 20_000;

/** An agent ready to run: real model, real endpoint, prompt loaded. */
export type AgentSpec = {
  name: string;
  role: string;
  model: string;
  endpoint: string;
  /** The program that runs the agent, a name of the table in `runtimes.ts`. */
  runtime: string;
  /** The runtime picks the closest level the provider declares. */
  effort: string;
  /** Name of the entry of the account's settings that holds the LLM key. */
  apiKeyEnv: string;
  systemPrompt: string;
  promptHash: string;
};

/** Fill in the defaults of an agent; the prompt hash is taken from the prompt as given here. */
export function agentSpec(
  fields: Pick<AgentSpec, "name" | "role" | "model" | "endpoint"> & Partial<AgentSpec>,
): AgentSpec {
  const defaults = { runtime: "pi", effort: "medium", apiKeyEnv: "LLM_API_KEY", systemPrompt: "", promptHash: "" };
  const spec = { ...defaults, ...fields };
  if (!spec.promptHash && spec.systemPrompt) {
    spec.promptHash = createHash("sha256").update(spec.systemPrompt, "utf8").digest("hex");
  }
  return spec;
}

/** A tool call requested by a model. */
export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

/** A tool an agent may use: `execute` receives the arguments already checked against `input`. */
export type ToolSpec = {
  name: string;
  description: string;
  input: z.ZodObject;
  // Method syntax on purpose: a tool may declare the narrower type `z.infer<typeof input>`.
  execute(args: Record<string, unknown>): unknown;
};

/** One message of an agent's chat. */
export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  name?: string | null;
  tool_call_id?: string | null;
  tool_calls?: ToolCall[] | null;
};

/** Tokens of one reply, for accounting only. `cost` is null when the provider did not report it. */
export type Usage = { prompt_tokens: number; completion_tokens: number; cost: number | null };

/** One answer of the model. */
export type ModelReply = { content: string; tool_calls: ToolCall[]; usage: Usage; duration_ms: number };

/** How a run ended. */
export type RunResult = {
  run_id: string;
  /** Text of the last reply. */
  content: string;
  /** False when AI Fund stopped the agent while it was still asking for tools. */
  finished: boolean;
  /** What the run added to the chat. */
  messages: ChatMessage[];
};

export type RunOptions = {
  /** Executes a tool and returns the text for the model; usually `executeTool(tools, call)`. */
  runTool: (call: ToolCall) => string | Promise<string>;
  maxReplies: number;
  onReply?: (reply: ModelReply) => void;
  /** Asked after the tools of a reply: false stops the run before the next model call. */
  keepGoing?: () => boolean;
  signal?: AbortSignal;
  /** Where the run belongs (cycle, ticker, conversation); recorded with it. */
  labels?: Record<string, unknown>;
};

/** Runs an agent until it stops asking for tools. */
export type AgentHarness = {
  run(agent: AgentSpec, messages: ChatMessage[], tools: ToolSpec[], options: RunOptions): Promise<RunResult>;
  /** Cancel every run in progress and refuse new ones. */
  close(): void;
};

/** What happened in one run, given to `onRun` once it is over. */
export type RunSummary = {
  run_id: string;
  agent: string;
  model: string;
  /** Name and version of the runtime. */
  harness: string;
  harness_version: string;
  /** "ok" or the name of the error: "HarnessError", "ProviderError", "RunCancelled". */
  status: string;
  error: string | null;
  replies: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost: number | null;
  duration_ms: number;
  [label: string]: unknown;
};

/** What a runtime is created with: the account's keys and the user's limits. */
export type RuntimeOptions = {
  /** The account's LLM keys. */
  env: Record<string, string | undefined>;
  onRun?: (run: RunSummary) => void;
  /** Limit of one model reply, retries included. */
  replyTimeoutMs: number;
  /** Limit of one HTTP request, until the provider starts answering. */
  requestTimeoutMs: number;
  /** Retries of a request that failed for a temporary reason. */
  maxRetries: number;
};

/** The run failed. `messages` is the work already done: add it to the chat to resume from there. */
export class HarnessError extends Error {
  messages: ChatMessage[];

  constructor(text: string, messages: ChatMessage[] = []) {
    super(text);
    this.name = new.target.name;
    this.messages = [...messages];
  }
}

/** The LLM provider refused or failed the request; `status` is its HTTP status, if any. */
export class ProviderError extends HarnessError {
  status: number | null;

  constructor(text: string, messages: ChatMessage[] = [], status: number | null = null) {
    super(text, messages);
    this.status = status;
  }
}

/** AI Fund cancelled the run: do not retry it. */
export class RunCancelled extends HarnessError {}

/** Run the requested tool and return its result, or its error, as text for the model. */
export async function executeTool(tools: ToolSpec[], call: ToolCall): Promise<string> {
  const tool = tools.find((candidate) => candidate.name === call.name);
  if (!tool) return `Error: unknown tool '${call.name}'`;
  try {
    const result = await tool.execute(tool.input.parse(call.args));
    return JSON.stringify(result ?? null).slice(0, MAX_TOOL_RESULT_CHARS);
  } catch (error) {
    // The model must read the error and correct itself.
    log.warning(`Tool ${call.name} failed: ${errorText(error)}`);
    return `Error: ${error instanceof z.ZodError ? z.prettifyError(error) : errorText(error)}`;
  }
}
