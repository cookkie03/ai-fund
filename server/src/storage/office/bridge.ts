/** Bridge conversations, messages, actions, relay subscriptions and the briefing mark. */
import { systemClock, toIso } from "../../clock.ts";
import type { OfficeDb } from "../office-db.ts";
import { jsonText } from "./json-text.ts";

export type ConversationStatus = "idle" | "thinking";
export type BridgeMessageKind = "text" | "agent_relay" | "action" | "error";
export type BridgeActionStatus = "pending" | "confirmed" | "dismissed" | "executed" | "failed";

export type BridgeConversationRow = {
  id: number;
  title: string;
  created_ts: string;
  updated_ts: string;
  status: ConversationStatus;
  archived: number;
};
export type BridgeMessageRow = {
  id: number;
  conversation_id: number;
  author: string;
  kind: BridgeMessageKind;
  text: string;
  ts: string;
  context_json: string | null;
  refs_json: string | null;
  action_id: number | null;
};
/** A stored action with its JSON columns decoded. */
export type BridgeAction = {
  id: number;
  conversation_id: number;
  command: string;
  payload_json: string;
  summary: string;
  capital: boolean;
  status: BridgeActionStatus;
  preview_json: string | null;
  result_reasons_json: string;
  decided_ts: string | null;
  decided_by: string | null;
  created_ts: string;
  payload: any;
  preview: any;
  result_reasons: string[];
};

/** Starts a conversation and returns its id. */
export function createBridgeConversation(db: OfficeDb, conversation: {
  title: string;
  createdTs?: string;
  status?: ConversationStatus;
  archived?: boolean;
}): number {
  const ts = conversation.createdTs ?? toIso(systemClock());
  return db.transaction(() => {
    const id = db.run(
      "INSERT INTO bridge_conversations (title, created_ts, updated_ts, status, archived) VALUES (?, ?, ?, ?, ?)",
      conversation.title, ts, ts, conversation.status ?? "idle", conversation.archived ?? false,
    ).id;
    publishConversation(db, id);
    return id;
  });
}

/** Writes the current state of a bridge conversation to the event log. */
function publishConversation(db: OfficeDb, conversationId: number): void {
  const conversation = getBridgeConversation(db, conversationId);
  if (!conversation) return;
  db.eventLog?.append({
    type: "bridge.conversation",
    subject: `bridge_conv:${conversationId}`,
    payload: { conversation },
    actor: "bridge",
  });
}

/** One conversation, or `null`. */
export function getBridgeConversation(db: OfficeDb, conversationId: number): BridgeConversationRow | null {
  return db.get<BridgeConversationRow>("SELECT * FROM bridge_conversations WHERE id = ?", conversationId) ?? null;
}

/** Changes the title, status or archived mark; `updated_ts` always moves. */
export function updateBridgeConversation(db: OfficeDb, change: {
  conversationId: number;
  title?: string | null;
  status?: ConversationStatus | null;
  archived?: boolean | null;
  updatedTs?: string;
}): void {
  const { conversationId, status } = change;
  if (status != null && status !== "idle" && status !== "thinking") {
    throw new Error(`Invalid bridge conversation status: ${status}`);
  }
  db.transaction(() => {
    db.run(
      "UPDATE bridge_conversations SET title = COALESCE(?, title), status = COALESCE(?, status), " +
        "archived = COALESCE(?, archived), updated_ts = ? WHERE id = ?",
      change.title, status, change.archived, change.updatedTs ?? toIso(systemClock()), conversationId,
    );
    publishConversation(db, conversationId);
  });
}

/** Adds a message to a conversation and publishes it. */
export function appendBridgeMessage(db: OfficeDb, message: {
  conversationId: number;
  author: string;
  kind: BridgeMessageKind;
  text: string;
  ts?: string;
  context?: object | null;
  refs?: unknown[] | null;
  actionId?: number | null;
}): number {
  const { conversationId, author, kind, text } = message;
  if (!["text", "agent_relay", "action", "error"].includes(kind)) {
    throw new Error(`Invalid bridge message kind: ${kind}`);
  }
  const ts = message.ts ?? toIso(systemClock());
  const context = message.context ?? null;
  const refs = message.refs ?? null;
  const actionId = message.actionId ?? null;
  return db.transaction(() => {
    const id = db.run(
      "INSERT INTO bridge_messages (conversation_id, author, kind, text, ts, context_json, refs_json, action_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      conversationId, author, kind, text, ts,
      context && JSON.stringify(context), refs && JSON.stringify(refs), actionId,
    ).id;
    db.run("UPDATE bridge_conversations SET updated_ts = ? WHERE id = ?", ts, conversationId);
    db.eventLog?.append({
      type: "bridge.message",
      subject: `bridge_conv:${conversationId}`,
      payload: {
        conversation_id: conversationId,
        message: {
          id,
          conversation_id: conversationId,
          author,
          kind,
          text,
          ts,
          context,
          refs: refs ?? [],
          action: actionId ? getBridgeAction(db, actionId) : null,
        },
      },
      actor: author,
    });
    return id;
  });
}

/** The last `limit` messages of a conversation, oldest first. */
export function listBridgeMessages(db: OfficeDb, conversationId: number, limit = 100): BridgeMessageRow[] {
  return db.all<BridgeMessageRow>(
    "SELECT * FROM bridge_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?", conversationId, limit,
  ).reverse();
}

/** Records an action proposed in a conversation and returns its id. */
export function createBridgeAction(db: OfficeDb, action: {
  conversationId: number;
  command: string;
  payload: object | string;
  summary: string;
  capital?: boolean;
  status?: BridgeActionStatus;
  preview?: object | null;
  resultReasons?: string[] | null;
  createdTs?: string;
}): number {
  return db.transaction(() => {
    const id = db.run(
      "INSERT INTO bridge_actions (conversation_id, command, payload_json, summary, capital, status, " +
        "preview_json, result_reasons_json, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      action.conversationId, action.command, jsonText(action.payload), action.summary, action.capital ?? true,
      action.status ?? "pending", action.preview && JSON.stringify(action.preview),
      JSON.stringify(action.resultReasons ?? []), action.createdTs ?? toIso(systemClock()),
    ).id;
    db.eventLog?.append({
      type: "bridge.action",
      subject: `bridge_action:${id}`,
      payload: { conversation_id: action.conversationId, action: getBridgeAction(db, id) },
      actor: "bridge",
    });
    return id;
  });
}

/** One action with its JSON columns decoded, or `null`. */
export function getBridgeAction(db: OfficeDb, actionId: number): BridgeAction | null {
  const row = db.get("SELECT * FROM bridge_actions WHERE id = ?", actionId);
  if (!row) return null;
  return {
    ...row,
    payload: row.payload_json ? JSON.parse(row.payload_json) : {},
    preview: row.preview_json ? JSON.parse(row.preview_json) : null,
    result_reasons: row.result_reasons_json ? JSON.parse(row.result_reasons_json) : [],
    capital: Boolean(row.capital),
  } as BridgeAction;
}

/** Moves an action to a new status; absent details stay as stored. */
export function updateBridgeAction(db: OfficeDb, change: {
  actionId: number;
  status: BridgeActionStatus;
  resultReasons?: string[] | null;
  decidedTs?: string | null;
  decidedBy?: string | null;
  preview?: object | null;
}): void {
  const { actionId, decidedBy } = change;
  db.transaction(() => {
    db.run(
      "UPDATE bridge_actions SET status = ?, result_reasons_json = COALESCE(?, result_reasons_json), " +
        "decided_ts = COALESCE(?, decided_ts), decided_by = COALESCE(?, decided_by), " +
        "preview_json = COALESCE(?, preview_json) WHERE id = ?",
      change.status, change.resultReasons && JSON.stringify(change.resultReasons), change.decidedTs, decidedBy,
      change.preview && JSON.stringify(change.preview), actionId,
    );
    const action = getBridgeAction(db, actionId);
    if (!action) return;
    db.eventLog?.append({
      type: "bridge.action",
      subject: `bridge_action:${actionId}`,
      payload: { conversation_id: action.conversation_id, action },
      actor: decidedBy || "system",
    });
  });
}

/** Asks for the next reply of an agent on a topic to be copied into a conversation. */
export function subscribeBridgeRelay(db: OfficeDb, subscription: {
  agent: string;
  topic: string;
  conversationId: number;
  ts?: string;
}): void {
  db.run(
    "INSERT INTO bridge_relay_subscriptions (agent, topic, conversation_id, created_ts) VALUES (?, ?, ?, ?)",
    subscription.agent, subscription.topic, subscription.conversationId, subscription.ts ?? toIso(systemClock()),
  );
}

/** The conversations waiting for a reply of an agent on a topic. */
export function listBridgeRelaySubscriptions(db: OfficeDb, agent: string, topic: string): number[] {
  return db.all<{ conversation_id: number }>(
    "SELECT DISTINCT conversation_id FROM bridge_relay_subscriptions WHERE agent = ? AND topic = ?", agent, topic,
  ).map((row) => row.conversation_id);
}

/** Marks up to when Luca has seen the briefing, and returns that time. */
export function setBriefingSeen(db: OfficeDb, ts?: string | null): string {
  const seen = ts || toIso(systemClock());
  db.transaction(() => {
    db.run(
      "INSERT INTO briefing_state (key, value, updated_ts) VALUES ('last_seen_ts', ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
      seen, seen,
    );
    db.eventLog?.append({
      type: "briefing.updated",
      subject: `briefing:${seen}`,
      payload: { since: seen },
      actor: "system",
    });
  });
  return seen;
}
