/** What the Bridge works with, and the small writes its turns, decisions and briefing share. */
import type { AgentHarness, ModelReply } from "../agents/types.ts";
import { toIso } from "../clock.ts";
import type { Env } from "../config/env.ts";
import { getAgent, type OfficeSettings } from "../config/office-settings.ts";
import type { RuntimeEventLog } from "../runtime/events.ts";
import type { CommandResult, ReadContext } from "../runtime/types.ts";
import { appendBridgeMessage, type BridgeMessageKind } from "../storage/office/bridge.ts";
import { logLlmCall } from "../storage/office/logs.ts";

/** Cost booked for a model call whose provider reports none, so the daily budget still counts it. */
export const UNREPORTED_CALL_COST = 0.01;

/** What the Bridge of one account uses. */
export type BridgeContext = ReadContext & {
  events: RuntimeEventLog;
  /** The settings the account runs with now. */
  settings(): OfficeSettings;
  harness: AgentHarness;
  /** Runs a cockpit command by its API name. */
  execute(name: string, payload: unknown, actor: string, commandId?: string | null): Promise<CommandResult>;
};

/** The current time as stored text. */
export const nowIso = (context: BridgeContext) => toIso(context.clock());

/** `text` with every key and password of the account blanked out. */
export function hideKeys(env: Env, text: string): string {
  let safe = text;
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 4 && /KEY|SECRET|TOKEN|PASSWORD/i.test(name)) safe = safe.replaceAll(value, "***");
  }
  return safe;
}

/** Tells the cockpit what the Bridge is doing. */
export function showStatus(
  context: BridgeContext, conversationId: number, status: "thinking" | "tool" | "idle", tool: string | null = null,
): void {
  context.events.append({
    type: "bridge.status",
    subject: `bridge_conv:${conversationId}`,
    payload: { conversation_id: conversationId, status, tool },
    actor: "bridge",
  });
}

/** Saves a message of the Bridge; the storage publishes it to the cockpit. */
export function say(context: BridgeContext, conversationId: number, kind: BridgeMessageKind, text: string): number {
  return appendBridgeMessage(context.db, {
    conversationId, author: "bridge", kind, text: hideKeys(context.env, text), ts: nowIso(context),
  });
}

/** The daily budget of the Bridge and what it spent of it today. */
export function budget(context: BridgeContext): { limit: number; spent: number } {
  const limit = getAgent(context.settings(), "bridge").daily_budget || 10;
  const row = context.db.get<{ total: number | null }>(
    "SELECT SUM(cost) AS total FROM llm_calls WHERE agent = 'bridge' AND date(ts) = ?",
    context.clock().toISOString().slice(0, 10),
  );
  return { limit, spent: row?.total ?? 0 };
}

/** Records tokens and cost of one reply of the Bridge. */
export function logReply(context: BridgeContext, model: string, promptHash: string, reply: ModelReply): void {
  logLlmCall(context.db, {
    agent: "bridge",
    model,
    tokensIn: reply.usage.prompt_tokens,
    tokensOut: reply.usage.completion_tokens,
    cost: reply.usage.cost ?? UNREPORTED_CALL_COST,
    durationMs: reply.duration_ms,
    promptHash,
    ts: nowIso(context),
  });
}
