/** The logs of LLM calls and tool calls. */
import { systemClock, toIso } from "../../clock.ts";
import type { OfficeDb } from "../office-db.ts";
import { getChat } from "./agents.ts";
import { jsonText } from "./json-text.ts";

export type LlmCall = {
  agent: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  durationMs: number;
  chatId?: number | null;
  promptHash?: string | null;
  ts?: string;
};

/** Records one model reply with its tokens and cost. */
export function logLlmCall(db: OfficeDb, call: LlmCall): number {
  return db.run(
    "INSERT INTO llm_calls (ts, agent, chat_id, model, prompt_hash, tokens_in, tokens_out, cost, duration_ms) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    call.ts ?? toIso(systemClock()), call.agent, call.chatId, call.model, call.promptHash,
    call.tokensIn, call.tokensOut, call.cost, call.durationMs,
  ).id;
}

/** Records one tool call and publishes it. */
export function logToolCall(db: OfficeDb, call: {
  agent: string;
  tool: string;
  params?: object | string;
  result?: object | string;
  error?: string | null;
  chatId?: number | null;
  ts?: string;
  durationMs?: number | null;
  cycleId?: number | null;
  compacted?: boolean;
}): number {
  const { agent, tool } = call;
  const ts = call.ts ?? toIso(systemClock());
  const chatId = call.chatId ?? null;
  const cycleId = call.cycleId ?? null;
  const durationMs = call.durationMs ?? null;
  const error = call.error ?? null;
  const compacted = call.compacted ?? false;
  return db.transaction(() => {
    const id = db.run(
      "INSERT INTO tool_calls (ts, agent, chat_id, tool, params_json, result_json, error, " +
        "duration_ms, cycle_id, compacted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ts, agent, chatId, tool, jsonText(call.params ?? "{}"), jsonText(call.result ?? "{}"), error,
      durationMs, cycleId, compacted,
    ).id;
    db.eventLog?.append({
      type: "tool.called",
      subject: `tool:${id}`,
      payload: {
        id,
        agent,
        tool,
        chat_id: chatId,
        topic: chatId === null ? null : (getChat(db, chatId)?.topic ?? null),
        cycle_id: cycleId,
        duration_ms: durationMs,
        success: error === null,
        error,
        ts,
        compacted,
      },
      actor: agent,
    });
    return id;
  });
}
