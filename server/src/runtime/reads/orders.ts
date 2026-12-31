/** Orders and trades from the database, and the order history the broker keeps. */
import type { Order as AtBroker, Side } from "../../brokers/types.ts";
import { type DraftText, parseDraftJson } from "../../execution/order-draft.ts";
import { logger } from "../../log.ts";
import { tradePnl, tradeRMultiple } from "../../analysis/trade-results.ts";
import type { Param } from "../../storage/database.ts";
import type { OrderEventRow, OrderRow, TradeRow } from "../../storage/office/orders.ts";
import type { OfficeDb } from "../../storage/office-db.ts";
import { parseTs, tradeLevels } from "../portfolio.ts";
import type { ReadContext } from "../types.ts";

const log = logger("runtime.reads.orders");

/** A stored draft; the other names are those older rows used. */
export type StoredDraft = Partial<DraftText> & {
  qty?: number | string;
  order_type?: string;
  limit_price?: number | string | null;
  stop_loss?: number | string | null;
};
export type OrderEvent = Omit<OrderEventRow, "detail_json"> & { detail: Record<string, unknown> };
export type Order = ReturnType<typeof orderView>;
export type Trade = ReturnType<typeof tradeView>;
export type BrokerOrder = {
  id: string;
  parent_id: string | null;
  client_order_id: string;
  symbol: string | null;
  side: string | null;
  order_type: string | null;
  status: string;
  qty: number | null;
  filled_qty: number | null;
  limit_price: number | null;
  stop_price: number | null;
  avg_fill_price: number | null;
  submitted_at: string | null;
  filled_at: string | null;
  ours: boolean;
};

/** The first value among `keys` that reads as a number. */
function draftNumber(draft: StoredDraft, ...keys: (keyof StoredDraft)[]): number | null {
  for (const key of keys) {
    const value = draft[key];
    if (value === null || value === undefined || value === "") continue;
    const number = Number(value);
    if (!Number.isNaN(number)) return number;
  }
  return null;
}

/** An order row with the figures of its stored draft. */
function orderView(row: OrderRow, events: OrderEvent[] = []) {
  let draft: StoredDraft = {};
  try {
    draft = parseDraftJson(row.draft_json) as StoredDraft;
  } catch (error) {
    log.warning(`Order ${row.id}: draft unreadable`, error);
  }
  return {
    id: row.id,
    ticker: row.ticker,
    side: row.side as Side,
    qty: Number(draft.qty || draft.quantity || 0),
    order_type: String(draft.order_type || "bracket"),
    limit_price: draftNumber(draft, "limit_price", "entry"),
    stop_loss: draftNumber(draft, "stop_loss", "stop"),
    take_profit: draftNumber(draft, "take_profit"),
    client_order_id: row.client_order_id,
    broker_order_id: row.broker_order_id,
    proposal_id: row.proposal_id,
    status: row.status,
    approval_status: row.approval_status,
    draft_hash: row.draft_hash,
    draft_json: draft,
    created_ts: row.created_ts,
    events,
  };
}

/** Orders, newest first; `status` matches the order status or the approval status. */
export function orders(
  context: ReadContext,
  args: { status?: string | null; ticker?: string | null; limit?: number } = {},
) {
  let sql = "SELECT * FROM orders WHERE 1=1";
  const params: Param[] = [];
  if (args.status) {
    sql += " AND (status = ? OR approval_status = ?)";
    params.push(args.status, args.status);
  }
  if (args.ticker) {
    sql += " AND ticker = ?";
    params.push(args.ticker.toUpperCase().trim());
  }
  params.push(args.limit ?? 50);
  return context.db.all<OrderRow>(`${sql} ORDER BY id DESC LIMIT ?`, ...params).map((row) => orderView(row));
}

/** One order with its events, or null when it does not exist. */
export function order(context: ReadContext, args: { id: number }) {
  const row = context.db.get<OrderRow>("SELECT * FROM orders WHERE id = ?", args.id);
  if (!row) return null;
  const events = context.db.all<OrderEventRow>("SELECT * FROM order_events WHERE order_id = ? ORDER BY id ASC", args.id)
    .map((event): OrderEvent => ({
      id: event.id,
      order_id: event.order_id,
      ts: event.ts,
      event: event.event,
      detail: event.detail_json ? JSON.parse(event.detail_json) : {},
    }));
  return orderView(row, events);
}

/** A trade row with the figures worked out from it. */
function tradeView(db: OfficeDb, row: TradeRow) {
  const closed = row.closed_ts !== null;
  const pnl = closed ? tradePnl(row) : null;
  const opened = parseTs(row.opened_ts);
  const end = closed ? parseTs(row.closed_ts) : null;
  const [stop, target] = tradeLevels(db, row);
  return {
    id: row.id,
    ticker: row.ticker,
    entry_order_id: row.entry_order_id,
    entry_price: row.entry_price,
    exit_price: row.exit_price,
    qty: row.qty,
    exit_reason: row.exit_reason,
    opened_ts: row.opened_ts,
    closed_ts: row.closed_ts,
    pnl,
    r_multiple: closed ? tradeRMultiple(row, pnl) : null,
    duration_s: opened && end ? (end.getTime() - opened.getTime()) / 1000 : null,
    proposed_by: row.proposed_by ?? null,
    stop_price: stop,
    target_price: target,
    qty_remaining: closed ? null : Math.max(Number(row.qty) - Number(row.closed_qty || 0), 0),
  };
}

/** Trades, newest first; `status` is "open" or "closed". */
export function trades(
  context: ReadContext,
  args: { status?: string | null; ticker?: string | null; limit?: number } = {},
) {
  let sql = "SELECT * FROM trades WHERE 1=1";
  const params: Param[] = [];
  if (args.ticker) {
    sql += " AND ticker = ?";
    params.push(args.ticker.toUpperCase().trim());
  }
  if (args.status === "open") sql += " AND closed_ts IS NULL";
  else if (args.status === "closed") sql += " AND closed_ts IS NOT NULL";
  params.push(args.limit ?? 50);
  return context.db.all<TradeRow>(`${sql} ORDER BY id DESC LIMIT ?`, ...params)
    .map((row) => tradeView(context.db, row));
}

/**
 * The broker's own order history, legs flattened under their parent, newest first. `ours` marks the orders
 * this office placed. A broker that does not answer is an error; an account without keys has no history.
 */
export async function brokerOrders(context: ReadContext, args: { limit?: number; status?: "all" | "open" } = {}) {
  if (!context.broker) return [] as BrokerOrder[];
  const limit = Math.max(1, Math.min(args.limit ?? 50, 500));
  const found = await context.broker.getOrders({ status: args.status ?? "all", limit });
  const placed = context.db.all<{ client_order_id: string }>("SELECT client_order_id FROM orders");
  const ours = new Set(placed.map((row) => row.client_order_id));
  /** The value as a normal number, or null. */
  const number = (value: { toString(): string } | null) => (value === null ? null : Number(value.toString()));
  /** An order and its legs as one flat list, each leg pointing to its parent. */
  const flatten = (item: AtBroker, parent: string | null): BrokerOrder[] => [
    {
      id: item.id,
      parent_id: parent,
      client_order_id: item.client_order_id,
      symbol: item.symbol,
      side: item.side,
      order_type: item.order_type,
      status: item.status,
      qty: number(item.quantity),
      filled_qty: number(item.filled_quantity),
      limit_price: number(item.limit_price),
      stop_price: number(item.stop_price),
      avg_fill_price: number(item.average_fill_price),
      submitted_at: item.submitted_at,
      filled_at: item.filled_at,
      ours: ours.has(item.client_order_id),
    },
    ...item.legs.flatMap((leg) => flatten(leg, item.id)),
  ];
  return found.flatMap((item) => flatten(item, null));
}
