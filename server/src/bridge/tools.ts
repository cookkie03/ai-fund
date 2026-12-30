/** The Bridge's tools, each with its row in `tool_calls` and the events `tool.started` and `tool.finished`. */
import type { ToolSpec } from "../agents/types.ts";
import { errorText, logger } from "../log.ts";
import { logToolCall } from "../storage/office/logs.ts";
import { serialize } from "../tools/tool.ts";
import { bridgeActionTools } from "./action-tools.ts";
import { proposeActionTool } from "./capital.ts";
import { hideKeys, nowIso, type BridgeContext } from "./context.ts";
import { bridgeReadTools } from "./read-tools.ts";

const log = logger("bridge.tools");

/** `value` as plain JSON without any key of the account. */
function safe(context: BridgeContext, value: unknown): any {
  return JSON.parse(hideKeys(context.env, JSON.stringify(serialize(value))));
}

/** Wraps a tool so that each call is announced, recorded and free of keys. */
function recorded(context: BridgeContext, conversationId: number, tool: ToolSpec): ToolSpec {
  const { name } = tool;
  return {
    ...tool,
    /** Runs the tool between its two events. */
    async execute(args: Record<string, unknown>) {
      const started = performance.now();
      const ts = nowIso(context);
      const params = safe(context, args);
      /** Publishes one event of this call. */
      const publish = (type: string, payload: object) =>
        context.events.append({
          type,
          subject: `tool:bridge:${name}`,
          payload: { agent: "bridge", tool: name, conversation_id: conversationId, ...payload, ts },
          actor: "bridge",
        });
      /** Records the call and announces how it ended. */
      const finish = (result: unknown, error: string | null) => {
        const duration = Math.floor(performance.now() - started);
        try {
          logToolCall(context.db, {
            agent: "bridge", tool: name, params, result: result as object, error, ts, durationMs: duration,
          });
          publish("tool.finished", { duration_ms: duration, success: error === null, error });
        } catch (failure) {
          log.warning(`Failed to record the call of ${name}`, failure); // the tool itself already ran
        }
      };
      publish("tool.started", { params });
      let result: unknown;
      try {
        result = safe(context, await tool.execute(args));
      } catch (error) {
        const reason = hideKeys(context.env, errorText(error));
        finish({}, reason);
        throw new Error(reason);
      }
      finish(result, null);
      return result;
    },
  };
}

/** The complete catalog of one conversation. `onProposed` hears the id of each action proposed. */
export function bridgeTools(context: BridgeContext, conversationId: number, hooks: {
  writeSummary: (since: string) => Promise<void>;
  onProposed: (actionId: number) => void;
}): ToolSpec[] {
  return [
    ...bridgeReadTools(context, hooks.writeSummary),
    ...bridgeActionTools(context, conversationId),
    proposeActionTool(context, conversationId, hooks.onProposed),
  ].map((tool) => recorded(context, conversationId, tool));
}
