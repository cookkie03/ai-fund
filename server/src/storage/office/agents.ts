/** Agents, their chats and chat messages. */
import { systemClock, toIso } from "../../clock.ts";
import type { OfficeDb } from "../office-db.ts";
import { appendBridgeMessage, listBridgeRelaySubscriptions } from "./bridge.ts";
import { jsonText } from "./json-text.ts";

export type AgentStatus = "working" | "waiting" | "idle";
export type MessageKind = "original" | "summary";

export type AgentRow = {
  name: string;
  role: string;
  config_json: string;
  prompt_hash: string | null;
  status: AgentStatus;
  current_task_json: string | null;
  last_activity_ts: string | null;
};
export type ChatRow = { id: number; agent: string; topic: string; created_at: string };
export type MessageRow = {
  id: number;
  chat_id: number;
  author: string;
  ts: string;
  text: string;
  kind: MessageKind;
  cycle_id: number | null;
};

/** Creates an agent or updates its role, configuration and prompt hash. */
export function registerAgent(db: OfficeDb, agent: {
  name: string;
  role: string;
  config?: object | string;
  promptHash?: string | null;
}): void {
  db.run(
    "INSERT INTO agents (name, role, config_json, prompt_hash) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(name) DO UPDATE SET role = excluded.role, config_json = excluded.config_json, " +
      "prompt_hash = excluded.prompt_hash",
    agent.name, agent.role, jsonText(agent.config ?? "{}"), agent.promptHash,
  );
}

/** Sets what an agent is doing now and publishes it. */
export function setAgentStatus(db: OfficeDb, change: {
  agent: string;
  status: AgentStatus;
  currentTask?: Record<string, unknown> | null;
  ts?: string;
}): void {
  const { agent, status } = change;
  if (!["working", "waiting", "idle"].includes(status)) throw new Error("Invalid agent status");
  const currentTask = change.currentTask ?? null;
  const taskJson = currentTask && Object.keys(currentTask).length > 0 ? JSON.stringify(currentTask) : null;
  const ts = change.ts ?? toIso(systemClock());
  db.transaction(() => {
    db.run(
      "INSERT INTO agents(name, role, status, current_task_json, last_activity_ts) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(name) DO UPDATE SET status=excluded.status, current_task_json=excluded.current_task_json, " +
        "last_activity_ts=excluded.last_activity_ts",
      agent, agent, status, taskJson, ts,
    );
    db.eventLog?.append({
      type: "agent.status",
      subject: `agent:${agent}`,
      payload: { agent, status, current_task: currentTask, ts },
      actor: agent,
    });
  });
}

/** One agent, or `null`. */
export function getAgent(db: OfficeDb, name: string): AgentRow | null {
  return db.get<AgentRow>("SELECT * FROM agents WHERE name = ?", name) ?? null;
}

/** The id of the chat of an agent on a topic, creating the chat (and the agent) when missing. */
export function getOrCreateChat(db: OfficeDb, agent: string, topic: string): number {
  return db.transaction(() => {
    db.run("INSERT INTO agents(name, role) VALUES (?, ?) ON CONFLICT(name) DO NOTHING", agent, agent);
    db.run(
      "INSERT INTO chats (agent, topic, created_at) VALUES (?, ?, ?) ON CONFLICT(agent, topic) DO NOTHING",
      agent, topic, toIso(systemClock()),
    );
    return db.get<{ id: number }>("SELECT id FROM chats WHERE agent = ? AND topic = ?", agent, topic)!.id;
  });
}

/** One chat, or `null`. */
export function getChat(db: OfficeDb, chatId: number): ChatRow | null {
  return db.get<ChatRow>("SELECT * FROM chats WHERE id = ?", chatId) ?? null;
}

/** Adds a message to a chat, publishes it and forwards it to the Bridge conversations waiting for it. */
export function appendMessage(db: OfficeDb, message: {
  chatId: number;
  author: string;
  text: string;
  kind?: MessageKind;
  cycleId?: number | null;
  ts?: string;
}): number {
  const { chatId, author, text } = message;
  const kind = message.kind ?? "original";
  if (kind !== "original" && kind !== "summary") throw new Error(`Invalid message kind: ${kind}`);
  const cycleId = message.cycleId ?? null;
  const ts = message.ts ?? toIso(systemClock());
  return db.transaction(() => {
    const messageId = db.run(
      "INSERT INTO messages (chat_id, author, ts, text, kind, cycle_id) VALUES (?, ?, ?, ?, ?, ?)",
      chatId, author, ts, text, kind, cycleId,
    ).id;
    const chat = getChat(db, chatId);
    db.eventLog?.append({
      type: "chat.message",
      subject: `chat:${chatId}`,
      payload: {
        chat_id: chatId,
        message_id: messageId,
        agent: chat?.agent ?? null,
        topic: chat?.topic ?? null,
        author,
        text,
        kind,
        cycle_id: cycleId,
        ts,
      },
      actor: author,
    });
    if (chat && !["bridge", "system", "user", "luca"].includes(author)) {
      relayToBridge(db, chat, { author, text, ts });
    }
    return messageId;
  });
}

/** Copies an agent's reply into each subscribed Bridge conversation, once. Caller holds the transaction. */
function relayToBridge(db: OfficeDb, chat: ChatRow, reply: { author: string; text: string; ts: string }): void {
  const { author, text, ts } = reply;
  const conversationIds = listBridgeRelaySubscriptions(db, chat.agent, chat.topic);
  if (conversationIds.length === 0) return;
  const context = { page: "office", ticker: chat.topic, ref: { type: "agent", id: author } };
  for (const conversationId of conversationIds) {
    const id = appendBridgeMessage(db, { conversationId, author, kind: "agent_relay", text, ts, context });
    db.eventLog?.append({
      type: "bridge.message",
      subject: `bridge_conv:${conversationId}`,
      payload: {
        conversation_id: conversationId,
        message: {
          id,
          conversation_id: conversationId,
          author,
          kind: "agent_relay",
          text,
          ts,
          context,
          refs: [],
          action: null,
        },
      },
      actor: author,
    });
    const notify = db.onBridgeRelay;
    if (notify) db.afterCommit(() => notify(conversationId));
  }
  db.run("DELETE FROM bridge_relay_subscriptions WHERE agent = ? AND topic = ?", chat.agent, chat.topic);
}

/** The messages of a chat, oldest first. */
export function listMessages(db: OfficeDb, chatId: number): MessageRow[] {
  return db.all<MessageRow>("SELECT * FROM messages WHERE chat_id = ? ORDER BY ts ASC, id ASC", chatId);
}

/** Adds a summary message; the original messages stay. */
export function compactChat(db: OfficeDb, summary: {
  chatId: number;
  summaryText: string;
  author?: string;
  cycleId?: number | null;
  ts?: string;
}): number {
  return appendMessage(db, {
    chatId: summary.chatId,
    author: summary.author ?? "system",
    text: summary.summaryText,
    kind: "summary",
    cycleId: summary.cycleId,
    ts: summary.ts,
  });
}
