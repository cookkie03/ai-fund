/** The Bridge tools that act without moving money: messages to agents, watchlist, notes, tasks, data and drawings. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { appendMessage, getOrCreateChat } from "../storage/office/agents.ts";
import { subscribeBridgeRelay } from "../storage/office/bridge.ts";
import { enqueueScheduledTask } from "../storage/office/cycles.ts";
import { defineTool } from "../tools/tool.ts";
import { isPortfolioManager } from "../workflows/context.ts";
import { nowIso, type BridgeContext } from "./context.ts";

/** Sends a message to an agent; its next reply comes back into the conversation. */
function messageAgent(context: BridgeContext, conversationId: number, agent: string, topic: string, body: string) {
  const { db } = context;
  const now = nowIso(context);
  return db.transaction(() => {
    const chatId = getOrCreateChat(db, agent, topic);
    const text = `[On behalf of the operator]\n${body}`;
    const messageId = appendMessage(db, { chatId, author: "bridge", text, ts: now });
    subscribeBridgeRelay(db, { agent, topic, conversationId, ts: now });
    // A message to the Portfolio Manager also wakes it up.
    if (isPortfolioManager(agent)) {
      const ticker = topic.toUpperCase();
      const taskId = enqueueScheduledTask(db, {
        agent: "portfolio_manager", chat: ticker, whenTs: now, source: "manual", reason: body,
        data: { ticker, from_bridge: true },
      });
      context.events.append({
        type: "task.enqueued",
        subject: `task:${taskId}`,
        payload: { task_id: taskId, agent: "portfolio_manager", ticker, reason: body },
        actor: "bridge",
      });
    }
    return { status: "delivered", chat_id: chatId, message_id: messageId, agent, topic };
  });
}

/** The tools that act at once, as the actor "bridge". */
export function bridgeActionTools(context: BridgeContext, conversationId: number): ToolSpec[] {
  /** Runs a cockpit command as the actor "bridge". */
  const run = (name: string, payload: object) => context.execute(name, payload, "bridge");
  const ticker = z.string().describe("Ticker symbol");
  return [
    defineTool({
      name: "message_agent",
      description:
        "Send a message to an agent on behalf of the operator. Any reply will automatically relay into this " +
        "conversation.",
      input: z.object({
        agent: z.string().describe("Target agent name (e.g. portfolio_manager, technical_analyst)"),
        topic: z.string().describe("Chat topic or ticker (e.g. NVDA, semiconductors, cockpit)"),
        text: z.string().describe("Message body to send on behalf of the operator"),
      }),
      execute: (args) =>
        messageAgent(context, conversationId, args.agent.trim().toLowerCase(), args.topic.trim(), args.text.trim()),
    }),
    defineTool({
      name: "add_watchlist",
      description: "Add a ticker to the active watchlist.",
      input: z.object({
        ticker: z.string().describe("Ticker symbol to add to watchlist"),
        note: z.string().nullable().default(null).describe("Optional note"),
      }),
      execute: (args) => run("add_watchlist", args),
    }),
    defineTool({
      name: "remove_watchlist",
      description: "Remove a ticker from the active watchlist.",
      input: z.object({ ticker: z.string().describe("Ticker symbol to remove from watchlist") }),
      execute: (args) => run("remove_watchlist", args),
    }),
    defineTool({
      name: "add_dossier_note",
      description: "Add an authoritative note to a ticker dossier signed 'Bridge for the operator'.",
      input: z.object({ ticker, text: z.string().describe("Note content to append to dossier") }),
      execute: (args) =>
        run("add_dossier_note", { ticker: args.ticker, text: `[Bridge for the operator] ${args.text.trim()}` }),
    }),
    defineTool({
      name: "enqueue_task",
      description: "Enqueue a new Scheduled task for an agent.",
      input: z.object({
        agent: z.string().describe("Agent to assign the task to"),
        ticker: z.string().describe("Ticker or chat topic"),
        reason: z.string().describe("Reason / prompt for the task"),
        when_ts: z.string().nullable().default(null).describe("Scheduled ISO 8601 UTC timestamp"),
      }),
      execute: (args) => run("enqueue_task", args),
    }),
    defineTool({
      name: "refresh_data",
      description: "Trigger background pre-fetch / refresh of market and portfolio data.",
      input: z.object({
        kinds: z.array(z.string()).nullable().default(null)
          .describe("Kinds of data to refresh (e.g. ['prices', 'portfolio'])"),
        force: z.boolean().default(false).describe("Whether to force cache invalidation"),
      }),
      execute: (args) => run("refresh_data", args),
    }),
    defineTool({
      name: "upsert_annotation",
      description: "Create or update a chart annotation or drawing.",
      input: z.object({
        id: z.string().describe("Annotation ID"),
        ticker,
        drawing: z.record(z.string(), z.unknown()).describe("Drawing data structure"),
        timeframe: z.string().nullable().default(null).describe("Chart timeframe"),
        status: z.enum(["active", "struck"]).default("active"),
      }),
      // Crossing out goes through strike_annotation: the status is not written here.
      execute: ({ status, ...drawing }) => run("upsert_annotation", drawing),
    }),
    defineTool({
      name: "strike_annotation",
      description: "Cross out / strike an existing chart annotation.",
      input: z.object({ id: z.string().describe("Annotation ID"), ticker }),
      execute: ({ id }) => run("strike_annotation", { id }),
    }),
    defineTool({
      name: "mark_inbox_read",
      description: "Mark an inbox item as read.",
      input: z.object({ item_id: z.int().positive().describe("Inbox item ID to mark as read") }),
      execute: (args) => run("mark_inbox_read", args),
    }),
  ];
}
