/** How a tool is declared, and the wrapper that records every call. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { toIso } from "../clock.ts";
import { Decimal } from "../decimal.ts";
import { errorText, logger } from "../log.ts";
import { logToolCall } from "../storage/office/logs.ts";
import { nowIso } from "./context.ts";
import type { Caller, ToolContext } from "./context.ts";

const log = logger("tools.tool");

/** A tool whose `execute` receives the types of its `input`. */
export function defineTool<Input extends z.ZodObject>(tool: {
  name: string;
  description: string;
  input: Input;
  execute: (args: z.infer<Input>) => unknown;
}): ToolSpec {
  return tool as ToolSpec;
}

/** A tool result as plain JSON values: the model reads a Decimal as a number. */
export function serialize(value: unknown): unknown {
  if (value instanceof Decimal) return value.toNumber();
  if (value instanceof Date) return toIso(value);
  if (Array.isArray(value)) return value.map(serialize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serialize(item)]));
  }
  return value ?? null;
}

/** The same tool, with its row in `tool_calls` and the events `tool.started` and `tool.finished`. */
export function recorded(context: ToolContext, caller: Caller, tool: ToolSpec): ToolSpec {
  const { agentName: agent, chatId, cycleId } = caller;
  const { name } = tool;

  /** Writes an event about this tool to the event log. */
  function publish(type: string, payload: Record<string, unknown>): void {
    context.db.eventLog?.append({
      type,
      subject: `tool:${agent}:${name}`,
      payload: { agent, tool: name, chat_id: chatId, cycle_id: cycleId, ...payload, ts: nowIso(context) },
      actor: agent,
    });
  }

  /** Records the finished tool call and announces it; a failure to record is only logged. */
  function finish(params: object, started: number, result: unknown, error: string | null): void {
    const duration = Math.round(performance.now() - started);
    try {
      logToolCall(context.db, {
        agent, tool: name, params, result: (result ?? {}) as object, error, chatId, cycleId,
        ts: nowIso(context), durationMs: duration,
      });
    } catch (failure) {
      log.warning("Failed to record tool call", failure); // the tool itself worked
    }
    publish("tool.finished", { duration_ms: duration, success: error === null, error });
  }

  return {
    ...tool,
    /** Runs the tool, recording the call whether it succeeds or throws. */
    async execute(args: Record<string, unknown>) {
      const started = performance.now();
      const params = serialize(args) as object;
      publish("tool.started", { params });
      let result: unknown;
      try {
        result = serialize(await tool.execute(args));
      } catch (error) {
        finish(params, started, null, errorText(error));
        throw error;
      }
      finish(params, started, result, null);
      return result;
    },
  };
}
