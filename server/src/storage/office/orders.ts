/** Orders, their broker events and the trades they open. */
import { systemClock, toIso } from "../../clock.ts";
import type { Param } from "../database.ts";
import type { OfficeDb } from "../office-db.ts";
import { jsonText } from "./json-text.ts";

export type ApprovalStatus = "auto" | "pending" | "approved" | "rejected" | "expired";
export type ExitReason = "tp" | "sl" | "pm_sell" | "expired" | "reconciled_unknown";

export type OrderRow = {
  id: number;
  ticker: string;
  side: string;
  draft_json: string;
  draft_hash: string;
  approval_status: ApprovalStatus;
  client_order_id: string;
  broker_order_id: string | null;
  status: string;
  created_ts: string;
  proposal_id: number | null;
};

export type OrderEventRow = { id: number; order_id: number; ts: string; event: string; detail_json: string };

export type TradeRow = {
  id: number;
  ticker: string;
  entry_order_id: number;
  opened_ts: string;
  closed_ts: string | null;
  exit_reason: ExitReason | null;
  entry_price: number;
  exit_price: number | null;
  qty: number;
  events_json: string;
  stop_price: number | null;
  target_price: number | null;
  initial_stop: number | null;
  proposed_by: string | null;
  closed_qty: number;
  realized_pnl: number | null;
};

export type ProposalRow = {
  id: number;
  ticker: string;
  agent: string;
  status: string;
  direction: string;
  conviction: number;
  sizing_fraction: number | null;
  risk_reward: number | null;
  submitted_ts: string;
  decided_ts: string | null;
  decided_by: string | null;
  reason: string;
  cycle_id: number | null;
  decision_reason: string | null;
  proposed_entry: number | null;
};

/** Stores a new order and returns its id. `proposalId` is absent for orders made by hand. */
export function insertOrder(db: OfficeDb, order: {
  ticker: string;
  side: string;
  draft: object | string;
  draftHash: string;
  approvalStatus: ApprovalStatus;
  clientOrderId: string;
  status: string;
  brokerOrderId?: string | null;
  createdTs?: string;
  proposalId?: number | null;
}): number {
  checkApprovalStatus(order.approvalStatus);
  return db.run(
    "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, " +
      "client_order_id, broker_order_id, status, created_ts, proposal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    order.ticker, order.side, jsonText(order.draft), order.draftHash, order.approvalStatus,
    order.clientOrderId, order.brokerOrderId, order.status, order.createdTs ?? toIso(systemClock()), order.proposalId,
  ).id;
}

/** Throws when the approval status is not a known one. */
function checkApprovalStatus(status: ApprovalStatus): void {
  if (!["auto", "pending", "approved", "rejected", "expired"].includes(status)) {
    throw new Error(`Invalid approval status: ${status}`);
  }
}

/** One order, or `null`. */
export function getOrder(db: OfficeDb, orderId: number): OrderRow | null {
  return db.get<OrderRow>("SELECT * FROM orders WHERE id = ?", orderId) ?? null;
}

/** The order with our own idempotency id, or `null`. */
export function getOrderByClientId(db: OfficeDb, clientOrderId: string): OrderRow | null {
  return db.get<OrderRow>("SELECT * FROM orders WHERE client_order_id = ?", clientOrderId) ?? null;
}

/** Sets the status of an order; an absent broker id or approval status stays as stored. */
export function updateOrderStatus(db: OfficeDb, change: {
  orderId: number;
  status: string;
  brokerOrderId?: string | null;
  approvalStatus?: ApprovalStatus | null;
}): void {
  if (change.approvalStatus != null) checkApprovalStatus(change.approvalStatus);
  db.run(
    "UPDATE orders SET status = ?, broker_order_id = COALESCE(?, broker_order_id), " +
      "approval_status = COALESCE(?, approval_status) WHERE id = ?",
    change.status, change.brokerOrderId, change.approvalStatus, change.orderId,
  );
}

/** Records what happened to an order. */
export function insertOrderEvent(db: OfficeDb, event: {
  orderId: number;
  event: string;
  detail?: object | string;
  ts?: string;
}): number {
  return db.run(
    "INSERT INTO order_events (order_id, ts, event, detail_json) VALUES (?, ?, ?, ?)",
    event.orderId, event.ts ?? toIso(systemClock()), event.event, jsonText(event.detail ?? "{}"),
  ).id;
}

/** Stores the trade opened by an entry order and returns its id. */
export function insertTrade(db: OfficeDb, trade: {
  ticker: string;
  entryOrderId: number;
  entryPrice: number;
  qty: number;
  openedTs?: string;
  closedTs?: string | null;
  exitReason?: ExitReason | null;
  exitPrice?: number | null;
  events?: unknown[] | string;
  stopPrice?: number | null;
  targetPrice?: number | null;
  initialStop?: number | null;
  proposedBy?: string | null;
}): number {
  if (trade.exitReason != null && !["tp", "sl", "pm_sell", "expired"].includes(trade.exitReason)) {
    throw new Error(`Invalid exit reason: ${trade.exitReason}`);
  }
  return db.run(
    "INSERT INTO trades (ticker, entry_order_id, opened_ts, closed_ts, exit_reason, entry_price, exit_price, qty, " +
      "events_json, stop_price, target_price, initial_stop, proposed_by) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    trade.ticker, trade.entryOrderId, trade.openedTs ?? toIso(systemClock()), trade.closedTs, trade.exitReason,
    trade.entryPrice, trade.exitPrice, trade.qty, jsonText(trade.events ?? "[]"),
    trade.stopPrice, trade.targetPrice, trade.initialStop ?? trade.stopPrice, trade.proposedBy,
  ).id;
}

/** Updates the current stop, target or events of a trade; what is absent stays. */
export function updateTradeLevels(db: OfficeDb, change: {
  tradeId: number;
  stopPrice?: number | null;
  targetPrice?: number | null;
  events?: unknown[] | string | null;
}): void {
  db.run(
    "UPDATE trades SET stop_price = COALESCE(?, stop_price), target_price = COALESCE(?, target_price), " +
      "events_json = COALESCE(?, events_json) WHERE id = ?",
    change.stopPrice, change.targetPrice, eventsText(change.events), change.tradeId,
  );
}

/** The events as JSON text for the database, or null. */
function eventsText(events: unknown[] | string | null | undefined): Param {
  return events == null ? null : jsonText(events);
}

/** Replaces the shares bought and their average price with those of the broker's order. */
export function correctTradeQuantity(db: OfficeDb, fix: {
  tradeId: number;
  qty: number;
  entryPrice: number;
  events: unknown[];
}): void {
  db.run(
    "UPDATE trades SET qty = ?, entry_price = ?, events_json = ? WHERE id = ?",
    fix.qty, fix.entryPrice, JSON.stringify(fix.events), fix.tradeId,
  );
}

/** Gives a closed trade the price found later at the broker. */
export function setExitPrice(db: OfficeDb, exit: { tradeId: number; exitPrice: number; realizedPnl: number }): void {
  db.run(
    "UPDATE trades SET exit_price = ?, realized_pnl = ?, closed_qty = qty WHERE id = ?",
    exit.exitPrice, exit.realizedPnl, exit.tradeId,
  );
}

/** Adds a partial close to the closed quantity and the realized profit. */
export function addTradePartialClose(db: OfficeDb, close: {
  tradeId: number;
  qty: number;
  pnl: number;
  events?: unknown[] | string | null;
}): void {
  db.run(
    "UPDATE trades SET closed_qty = closed_qty + ?, realized_pnl = COALESCE(realized_pnl, 0) + ?, " +
      "events_json = COALESCE(?, events_json) WHERE id = ?",
    close.qty, close.pnl, eventsText(close.events), close.tradeId,
  );
}

/** Upper-case tickers with at least one open trade. */
export function openTradeTickers(db: OfficeDb): Set<string> {
  const rows = db.all<{ ticker: string }>("SELECT DISTINCT UPPER(ticker) AS ticker FROM trades WHERE closed_ts IS NULL");
  return new Set(rows.map((row) => row.ticker).filter((ticker) => ticker !== ""));
}

/** One trade, or `null`. */
export function getTrade(db: OfficeDb, tradeId: number): TradeRow | null {
  return db.get<TradeRow>("SELECT * FROM trades WHERE id = ?", tradeId) ?? null;
}

/** Closes a trade. The exit price is written as given; absent profit, quantity and events stay. */
export function closeTrade(db: OfficeDb, close: {
  tradeId: number;
  exitPrice?: number | null;
  exitReason?: ExitReason;
  closedTs?: string;
  events?: unknown[] | string | null;
  realizedPnl?: number | null;
  closedQty?: number | null;
}): void {
  const reason = close.exitReason ?? "tp";
  if (!["tp", "sl", "pm_sell", "expired", "reconciled_unknown"].includes(reason)) {
    throw new Error(`Invalid exit reason: ${reason}`);
  }
  db.run(
    "UPDATE trades SET exit_price = ?, exit_reason = ?, closed_ts = ?, events_json = COALESCE(?, events_json), " +
      "realized_pnl = COALESCE(?, realized_pnl), closed_qty = COALESCE(?, closed_qty) WHERE id = ?",
    close.exitPrice, reason, close.closedTs ?? toIso(systemClock()), eventsText(close.events),
    close.realizedPnl, close.closedQty, close.tradeId,
  );
}
