/** What an agent needs to run (model, endpoint, effort, prompt), the record of each reply and its daily budget. */
import { agentSpec, type AgentSpec, type ModelReply } from "../agents/types.ts";
import type { Env } from "../config/env.ts";
import { getAgent, resolveLlm, type AgentConfig, type OfficeSettings } from "../config/office-settings.ts";
import { errorText, logger } from "../log.ts";
import { loadPrompt } from "../prompts/loader.ts";
import type { LlmCall } from "../storage/office/logs.ts";
import { latestPromptVersion } from "../storage/office/versions.ts";
import type { OfficeDb } from "../storage/office-db.ts";

const log = logger("workflows.agent-specs");

const UNCONFIGURED: AgentConfig = { runtime: "pi", endpoint: "", model: "default", effort: "high", daily_budget: null };

/** The agent spent its daily LLM budget: no call is made until tomorrow. */
export class DailyBudgetExceeded extends Error {}

/** The settings of an agent; defaults when the agent is not configured. */
function configOf(settings: OfficeSettings, agentName: string): AgentConfig {
  try {
    return getAgent(settings, agentName);
  } catch (error) {
    log.warning(`Agent ${agentName} is not configured: using the default LLM settings`, error);
    return UNCONFIGURED;
  }
}

/**
 * The agent ready to run. A model or endpoint left on "default" becomes the account's one; the prompt is the
 * version edited in the cockpit, else the file in `prompts/`.
 */
export function buildAgentSpec(agentName: string, settings: OfficeSettings, env?: Env, db?: OfficeDb): AgentSpec {
  const config = configOf(settings, agentName);
  const [model, endpoint] = resolveLlm(config, env);
  let systemPrompt = "";
  try {
    const latestVersion = db ? (agent: string) => latestPromptVersion(db, agent) : undefined;
    systemPrompt = loadPrompt(agentName, { latestVersion }).text;
  } catch (error) {
    log.error(`No system prompt for ${agentName} (${errorText(error)}): the agent runs without one`);
  }
  return agentSpec({
    name: agentName, role: agentName, model, endpoint,
    runtime: config.runtime, effort: config.effort, systemPrompt,
  });
}

/** The tokens and cost of one model reply, ready for the registry. */
export function llmCallRecord(spec: AgentSpec, chatId: number, reply: ModelReply, ts: string): LlmCall {
  return {
    agent: spec.name,
    model: spec.model,
    tokensIn: reply.usage.prompt_tokens,
    tokensOut: reply.usage.completion_tokens,
    cost: reply.usage.cost ?? 0,
    durationMs: reply.duration_ms,
    chatId,
    promptHash: spec.promptHash,
    ts,
  };
}

/** Throws `DailyBudgetExceeded` when the agent already spent its daily budget (agents.<id>.daily_budget). */
export function checkDailyBudget(db: OfficeDb, settings: OfficeSettings, agentName: string, now: Date): void {
  let limit: number | null;
  try {
    limit = getAgent(settings, agentName).daily_budget;
  } catch (error) {
    log.debug(`No daily budget for ${agentName}: ${errorText(error)}`);
    return;
  }
  if (!limit) return;
  const pattern = agentName.startsWith("ticker:") ? "ticker:%" : agentName;
  const { spent } = db.get<{ spent: number }>(
    "SELECT COALESCE(SUM(cost), 0) AS spent FROM llm_calls WHERE agent LIKE ? AND ts LIKE ?",
    pattern, `${now.toISOString().slice(0, 10)}%`,
  )!;
  if (spent >= limit) {
    throw new DailyBudgetExceeded(
      `Daily budget of ${agentName} exhausted: ${spent.toFixed(2)} of ${limit.toFixed(2)} USD`,
    );
  }
}
