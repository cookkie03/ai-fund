/** Bridge conversations and the actions it proposed. */
import type { Param } from "../../storage/database.ts";
import type {
  BridgeAction as StoredAction, BridgeConversationRow, BridgeMessageRow,
} from "../../storage/office/bridge.ts";
import type { ReadContext } from "../types.ts";

/** What a capital action would do, as far as it could be said when it was proposed. */
export type ActionPreview = { ok: boolean; reasons: string[]; detail: unknown };
/** The page the user was on when writing. */
export type MessageContext = { page: string; ticker: string | null; ref: { type: string; id: string } | null };
/** Something a message mentions; `id` is a number for orders, trades and proposals. */
export type MessageRef = {
  type: "ticker" | "order" | "trade" | "proposal" | "agent";
  id: string | number;
  label: string;
};
type ActionRow = Omit<StoredAction, "capital" | "payload" | "preview" | "result_reasons"> & { capital: number };

/** A stored action with its JSON columns decoded. */
function actionView({ payload_json, preview_json, result_reasons_json, ...row }: ActionRow) {
  return {
    ...row,
    capital: Boolean(row.capital),
    payload: (payload_json ? JSON.parse(payload_json) : {}) as Record<string, unknown>,
    preview: (preview_json ? JSON.parse(preview_json) : null) as ActionPreview | null,
    result_reasons: (result_reasons_json ? JSON.parse(result_reasons_json) : []) as string[],
  };
}

export type BridgeAction = ReturnType<typeof actionView>;
export type LastBridgeMessage = Pick<BridgeMessageRow, "author" | "text" | "ts">;

/** Conversations, the latest first. `archived`: true or false filters, null shows both. */
export function bridgeConversations(
  context: ReadContext,
  args: { limit?: number; q?: string | null; archived?: boolean | null } = {},
) {
  const archived = args.archived === undefined ? false : args.archived;
  let sql = "SELECT c.*, " +
    "(SELECT COUNT(*) FROM bridge_messages m WHERE m.conversation_id = c.id) AS message_count, " +
    "(SELECT COUNT(*) FROM bridge_actions a WHERE a.conversation_id = c.id AND a.status = 'pending') " +
    "AS pending_actions FROM bridge_conversations c WHERE 1=1";
  const params: Param[] = [];
  if (archived !== null) {
    sql += " AND c.archived = ?";
    params.push(archived);
  }
  const text = args.q?.trim();
  if (text) {
    sql += " AND (c.title LIKE ? OR EXISTS " +
      "(SELECT 1 FROM bridge_messages m WHERE m.conversation_id = c.id AND m.text LIKE ?))";
    params.push(`%${text}%`, `%${text}%`);
  }
  params.push(args.limit ?? 50);
  type Found = BridgeConversationRow & { message_count: number; pending_actions: number };
  return context.db.all<Found>(`${sql} ORDER BY c.updated_ts DESC, c.id DESC LIMIT ?`, ...params).map((row) => ({
    ...row,
    archived: Boolean(row.archived),
    last_message: context.db.get<LastBridgeMessage>(
      "SELECT author, text, ts FROM bridge_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1", row.id,
    ) ?? null,
  }));
}

/** One conversation with its latest messages (those before the id `before`), or null. */
export function bridgeConversation(context: ReadContext, args: { id: number; limit?: number; before?: number | null }) {
  const { db } = context;
  const row = db.get<BridgeConversationRow>("SELECT * FROM bridge_conversations WHERE id = ?", args.id);
  if (!row) return null;
  const before = args.before ?? null;
  const messages = db.all<BridgeMessageRow>(
    "SELECT * FROM (SELECT * FROM bridge_messages WHERE conversation_id = ? AND (? IS NULL OR id < ?) " +
      "ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
    args.id, before, before, args.limit ?? 100,
  ).map(({ context_json, refs_json, action_id, ...message }) => {
    const action = action_id
      ? db.get<ActionRow>("SELECT * FROM bridge_actions WHERE id = ?", action_id)
      : undefined;
    return {
      ...message,
      context: (context_json ? JSON.parse(context_json) : null) as MessageContext | null,
      refs: (refs_json ? JSON.parse(refs_json) : []) as MessageRef[],
      action: action ? actionView(action) : null,
    };
  });
  return { ...row, archived: Boolean(row.archived), messages };
}

/** Actions, newest first; `status` may list several, separated by commas. */
export function bridgeActions(
  context: ReadContext,
  args: { status?: string | null; conversation_id?: number | null; limit?: number } = {},
) {
  let sql = "SELECT * FROM bridge_actions WHERE 1=1";
  const params: Param[] = [];
  const statuses = (args.status ?? "").split(",").map((status) => status.trim()).filter(Boolean);
  if (statuses.length) {
    sql += ` AND status IN (${statuses.map(() => "?").join(", ")})`;
    params.push(...statuses);
  }
  if (args.conversation_id != null) {
    sql += " AND conversation_id = ?";
    params.push(args.conversation_id);
  }
  params.push(args.limit ?? 50);
  return context.db.all<ActionRow>(`${sql} ORDER BY id DESC LIMIT ?`, ...params).map(actionView);
}
