/** Agents with their usage and tool calls, cycles, chats, scheduled tasks and the inbox. */
import type { Param } from "../../storage/database.ts";
import type { AgentRow, AgentStatus, MessageRow } from "../../storage/office/agents.ts";
import type { CycleRow, ScheduledTaskRow } from "../../storage/office/cycles.ts";
import type { InboxRow } from "../../storage/office/versions.ts";
import type { ReadContext } from "../types.ts";
import { runningSettings } from "./settings.ts";

/** What an agent works on: a cycle on a ticker, or the theme of a market analysis. */
export type CurrentTask = { cycle_id?: number; ticker?: string; chat_id?: number; theme?: string };
export type Message = Pick<MessageRow, "id" | "chat_id" | "author" | "ts" | "text" | "kind" | "cycle_id">;
export type ToolCallRow = {
  id: number;
  ts: string;
  agent: string;
  chat_id: number | null;
  tool: string;
  params_json: string;
  result_json: string;
  error: string | null;
  duration_ms: number | null;
  cycle_id: number | null;
  compacted: number;
  topic: string | null;
};
export type UsageRow = { agent: string; tokens_in: number; tokens_out: number; cost: number; calls: number };

/** The configured agents and one per ticker desk, with their state and use of today. */
export function agents(context: ReadContext) {
  const { db } = context;
  type Used = Omit<UsageRow, "calls">;
  const usage = new Map(db.all<Used>(
    "SELECT agent, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, SUM(cost) AS cost " +
      "FROM llm_calls WHERE date(ts) = ? GROUP BY agent",
    context.clock().toISOString().slice(0, 10),
  ).map((row) => [row.agent, row]));
  const states = new Map(db.all<AgentRow>("SELECT * FROM agents").map((row) => [row.name, row]));
  const configs = runningSettings(context).agents;
  const desk = configs.ticker_agent;
  const names = [
    ...Object.entries(configs).filter(([name]) => name !== "ticker_agent"),
    ...[...states.keys()].flatMap((name) => (name.startsWith("ticker:") && desk ? [[name, desk] as const] : [])),
  ];
  return names.map(([name, config]) => {
    const used = usage.get(name);
    const state = states.get(name);
    const isDesk = name.startsWith("ticker:");
    const tokensIn = Number(used?.tokens_in ?? 0);
    const tokensOut = Number(used?.tokens_out ?? 0);
    return {
      name,
      role: name,
      model: config.model,
      kind: (isDesk ? "ticker" : "core") as "ticker" | "core",
      ticker: isDesk ? name.slice("ticker:".length) : null,
      supervisor: isDesk ? "portfolio_manager" : null,
      status: (state ? state.status : "idle") as AgentStatus,
      current_task: (state?.current_task_json ? JSON.parse(state.current_task_json) : null) as CurrentTask | null,
      last_activity_ts: state?.last_activity_ts ?? null,
      today_tokens_in: tokensIn,
      today_tokens_out: tokensOut,
      today_tokens: tokensIn + tokensOut,
      today_cost: Number(used?.cost ?? 0),
    };
  });
}

/** Tool calls, oldest first: the latest `limit` ones, or the next ones after the id `after`. */
export function toolCalls(
  context: ReadContext,
  args: { agent?: string | null; cycle?: number | null; after?: number | null; limit?: number } = {},
) {
  let sql = "SELECT t.*, c.topic FROM tool_calls t LEFT JOIN chats c ON c.id = t.chat_id WHERE t.id > ?";
  const params: Param[] = [args.after ?? 0];
  if (args.agent != null) {
    sql += " AND t.agent = ?";
    params.push(args.agent);
  }
  if (args.cycle != null) {
    sql += " AND t.cycle_id = ?";
    params.push(args.cycle);
  }
  const latest = args.after == null;
  sql += ` ORDER BY t.id ${latest ? "DESC" : "ASC"} LIMIT ?`;
  params.push(args.limit ?? 100);
  const rows = context.db.all<ToolCallRow>(sql, ...params);
  if (latest) rows.reverse();
  return rows.map(({ params_json, result_json, ...row }) => ({
    ...row,
    params: JSON.parse(params_json) as unknown,
    result: JSON.parse(result_json) as unknown,
    success: row.error === null,
    compacted: Boolean(row.compacted),
  }));
}

/** Tokens and cost per agent; `from` is included and `to` is not, both ISO times with a zone. */
export function usage(
  context: ReadContext, args: { agent?: string | null; from?: string | null; to?: string | null } = {},
) {
  let sql = "SELECT agent, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, SUM(cost) AS cost, " +
    "COUNT(*) AS calls FROM llm_calls WHERE 1=1";
  const params: Param[] = [];
  if (args.agent != null) {
    sql += " AND agent = ?";
    params.push(args.agent);
  }
  if (args.from != null) {
    sql += " AND julianday(ts) >= julianday(?)";
    params.push(args.from);
  }
  if (args.to != null) {
    sql += " AND julianday(ts) < julianday(?)";
    params.push(args.to);
  }
  return context.db.all<UsageRow>(`${sql} GROUP BY agent ORDER BY agent`, ...params);
}

/** The chats of an agent, the most recently used first, with their last message. */
export function chatTopics(context: ReadContext, args: { agent: string }) {
  type Found = {
    id: number;
    topic: string;
    created_at: string;
    message_count: number;
    // The last message and its cycle: all null in an empty chat.
    message_id: number | null;
    text: string | null;
    author: string | null;
    ts: string | null;
    cycle_id: number | null;
    ticker: string | null;
  };
  return context.db.all<Found>(
    "SELECT c.id, c.topic, c.created_at, " +
      "(SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS message_count, " +
      "m.id AS message_id, m.text, m.author, m.ts, m.cycle_id, cy.ticker " +
      "FROM chats c LEFT JOIN messages m ON m.id = " +
      "(SELECT id FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1) " +
      "LEFT JOIN cycles cy ON cy.id = m.cycle_id WHERE c.agent = ? " +
      "ORDER BY COALESCE(m.ts, c.created_at) DESC, c.id DESC",
    args.agent,
  ).map((row) => ({
    id: row.id,
    topic: row.topic,
    title: row.topic,
    ticker: row.ticker,
    cycle_id: row.cycle_id,
    message_count: row.message_count,
    last_activity_ts: row.ts || row.created_at,
    last_message: row.message_id
      ? { id: row.message_id, text: row.text!, author: row.author!, ts: row.ts! }
      : null,
  }));
}

/** The fields of a chat message that the cockpit shows. */
const message = (row: MessageRow): Message => ({
  id: row.id,
  chat_id: row.chat_id,
  author: row.author,
  ts: row.ts,
  text: row.text,
  kind: row.kind,
  cycle_id: row.cycle_id,
});

/** The latest `limit` messages of one chat, oldest first. */
export function chat(context: ReadContext, args: { agent: string; topic: string; limit?: number }) {
  const found = context.db.get<{ id: number }>(
    "SELECT id FROM chats WHERE agent = ? AND topic = ?", args.agent, args.topic,
  );
  if (!found) return [];
  return context.db.all<MessageRow>(
    "SELECT * FROM (SELECT * FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
    found.id, args.limit ?? 50,
  ).map(message);
}

/** The fields of a cycle that the cockpit shows, with its messages. */
const cycleView = (row: CycleRow, messages: Message[] = []) => ({
  id: row.id,
  ticker: row.ticker,
  status: row.status as "open" | "closed",
  opened_ts: row.opened_ts,
  closed_ts: row.closed_ts,
  outcome: row.outcome as "accepted" | "deferred" | "auto_deferred" | "interrupted" | null,
  budget_used: (row.budget_used_json ? JSON.parse(row.budget_used_json) : {}) as Record<string, number>,
  messages,
});

export type Cycle = ReturnType<typeof cycleView>;

/** Analysis cycles, newest first. */
export function cycles(
  context: ReadContext,
  args: { ticker?: string | null; status?: string | null; limit?: number } = {},
) {
  let sql = "SELECT * FROM cycles WHERE 1=1";
  const params: Param[] = [];
  if (args.ticker) {
    sql += " AND ticker = ?";
    params.push(args.ticker.toUpperCase().trim());
  }
  if (args.status) {
    sql += " AND status = ?";
    params.push(args.status);
  }
  params.push(args.limit ?? 50);
  return context.db.all<CycleRow>(`${sql} ORDER BY id DESC LIMIT ?`, ...params).map((row) => cycleView(row));
}

/** One cycle with its messages, or null when it does not exist. */
export function cycle(context: ReadContext, args: { id: number }) {
  const row = context.db.get<CycleRow>("SELECT * FROM cycles WHERE id = ?", args.id);
  if (!row) return null;
  const messages = context.db.all<MessageRow>("SELECT * FROM messages WHERE cycle_id = ? ORDER BY id ASC", args.id);
  return cycleView(row, messages.map(message));
}

/** Scheduled tasks, newest first. */
export function scheduledTasks(context: ReadContext, args: { status?: string | null; limit?: number } = {}) {
  const status = args.status || null;
  return context.db.all<ScheduledTaskRow>(
    "SELECT * FROM scheduled_tasks WHERE (? IS NULL OR status = ?) ORDER BY id DESC LIMIT ?",
    status, status, args.limit ?? 50,
  ).map((row) => ({
    id: row.id,
    agent: row.agent,
    chat: row.chat,
    when_ts: row.when_ts,
    source: row.source,
    reason: row.reason,
    data: (row.data_json ? JSON.parse(row.data_json) : {}) as Record<string, unknown>,
    status: row.status,
    attempts: row.attempts,
    next_attempt_ts: row.next_attempt_ts,
    merged_into: row.merged_into,
  }));
}

/** Inbox entries, newest first. */
export function inbox(context: ReadContext, args: { unread_only?: boolean; limit?: number } = {}) {
  const unread = args.unread_only ? "WHERE read = 0 " : "";
  return context.db.all<InboxRow>(`SELECT * FROM inbox ${unread}ORDER BY id DESC LIMIT ?`, args.limit ?? 50)
    .map((row) => ({ id: row.id, ts: row.ts, kind: row.kind, text: row.text, read: Boolean(row.read) }));
}
