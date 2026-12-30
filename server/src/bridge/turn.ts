/** One reply of the Bridge: its context, the model at work with the tools, and the message it leaves. */
import { executeTool, HarnessError, RunCancelled, type ChatMessage } from "../agents/types.ts";
import { errorText, logger } from "../log.ts";
import {
  appendBridgeMessage, getBridgeConversation, listBridgeMessages, updateBridgeConversation,
} from "../storage/office/bridge.ts";
import { buildAgentSpec } from "../workflows/agent-specs.ts";
import { budget, hideKeys, logReply, nowIso, say, showStatus, type BridgeContext } from "./context.ts";
import { extractRefs, finalTitle } from "./refs.ts";
import { bridgeTools } from "./tools.ts";

const log = logger("bridge.turn");

/** Most replies of the model in one turn. */
const MAX_REPLIES = 10;

/** Aborting with this reason means AI Fund is stopping: the user asked for nothing. */
export const SHUTTING_DOWN = "shutting down";

/** The latest messages as the model reads them; what another agent wrote stays marked as a relay. */
function chatOf(context: BridgeContext, conversationId: number): ChatMessage[] {
  return listBridgeMessages(context.db, conversationId, 50).map((message) => ({
    role: message.author === "bridge" ? "assistant" : message.author === "luca" ? "user" : "system",
    content: message.kind === "agent_relay" ? `[Relay from ${message.author}]: ${message.text}` : message.text,
  }));
}

/** The last thing said in an interrupted run: it may explain an action it proposed. */
function lastText(messages: ChatMessage[]): string {
  return messages.findLast((message) => message.role === "assistant" && message.content)?.content ?? "";
}

/** Runs the model on the conversation and saves what it answers. */
async function reply(
  context: BridgeContext,
  conversationId: number,
  signal: AbortSignal,
  writeSummary: (since: string) => Promise<void>,
): Promise<void> {
  const { db } = context;
  const { limit, spent } = budget(context);
  if (spent >= limit) {
    say(context, conversationId, "error",
      `Bridge agent daily budget reached ($${spent.toFixed(2)} / $${limit.toFixed(2)}).`);
    return;
  }

  const proposed: number[] = [];
  const tools = bridgeTools(context, conversationId, { writeSummary, onProposed: (id) => proposed.push(id) });
  const spec = buildAgentSpec("bridge", context.settings(), context.env, db);
  let content: string;
  try {
    const result = await context.harness.run(spec, chatOf(context, conversationId), tools, {
      runTool: async (call) => {
        showStatus(context, conversationId, "tool", call.name);
        const text = hideKeys(context.env, await executeTool(tools, call));
        showStatus(context, conversationId, "thinking");
        return text;
      },
      maxReplies: MAX_REPLIES,
      onReply: (modelReply) => logReply(context, spec.model, spec.promptHash, modelReply),
      signal,
      labels: { conversation_id: conversationId },
    });
    content = result.content;
  } catch (error) {
    if (!(error instanceof HarnessError)) throw error;
    if (error instanceof RunCancelled) {
      if (signal.reason !== SHUTTING_DOWN) say(context, conversationId, "text", "Turn interrupted on request.");
    } else {
      log.error(`Bridge turn failed: ${hideKeys(context.env, error.message)}`);
      say(context, conversationId, "error", `Error while processing the turn: ${error.message}`);
    }
    content = lastText(error.messages);
  }
  if (!content) return;

  const text = hideKeys(context.env, content);
  const actionId = proposed.at(-1) ?? null;
  appendBridgeMessage(db, {
    conversationId, author: "bridge", kind: actionId ? "action" : "text", text, ts: nowIso(context),
    refs: extractRefs(text), actionId,
  });
}

/** Answers a conversation. Whatever happens, the conversation ends up idle. */
export async function runTurn(
  context: BridgeContext,
  conversationId: number,
  signal: AbortSignal,
  writeSummary: (since: string) => Promise<void>,
): Promise<void> {
  const { db } = context;
  try {
    updateBridgeConversation(db, { conversationId, status: "thinking", updatedTs: nowIso(context) });
    showStatus(context, conversationId, "thinking");
    await reply(context, conversationId, signal, writeSummary);
    const title = getBridgeConversation(db, conversationId)?.title;
    if (title?.endsWith("...")) {
      updateBridgeConversation(db, { conversationId, title: finalTitle(title), updatedTs: nowIso(context) });
    }
  } catch (error) {
    const reason = hideKeys(context.env, errorText(error));
    log.error(`Unhandled error in the Bridge turn of conversation ${conversationId}: ${reason}`);
    say(context, conversationId, "error", `Error while processing the turn: ${reason}`);
  } finally {
    updateBridgeConversation(db, { conversationId, status: "idle", updatedTs: nowIso(context) });
    showStatus(context, conversationId, "idle");
  }
}
