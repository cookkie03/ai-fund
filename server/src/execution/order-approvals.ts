/** Manual approval and rejection of pending orders, expiry and release of queued orders. */
import { appendMessage, getOrCreateChat } from "../storage/office/agents.ts";
import { getOrder, insertOrderEvent, updateOrderStatus, type OrderRow } from "../storage/office/orders.ts";
import { addInbox } from "../storage/office/versions.ts";
import { draftHash, orderDraft, parseDraftJson, type OrderDraft } from "./order-draft.ts";
import { gateCheck, submitOrder } from "./order-submission.ts";
import { nowText, outcome, type Outcome, type OrderFlow, type RiskContext } from "./order-types.ts";
import { isHalted } from "./system-halt.ts";

/** The order draft saved in the database row. */
const storedDraft = (order: OrderRow): OrderDraft => orderDraft(parseDraftJson(order.draft_json));

/**
 * Approves a pending order and sends it. It fails if the draft given no longer matches the stored hash, and the
 * Risk Gate runs again when a fresh context is given. The caller holds the lock.
 */
export async function approve(
  flow: OrderFlow, orderId: number, current: { draft?: OrderDraft; context?: RiskContext } = {},
): Promise<Outcome> {
  const { db } = flow;
  const order = getOrder(db, orderId);
  if (!order || order.approval_status !== "pending") {
    return outcome({ status: "deferred", reasons: [`Order ${orderId} is not pending approval`] });
  }
  /** The result for an order left waiting, with the reasons. */
  const deferred = (reasons: string[]) => outcome({ status: "deferred", order_id: orderId, reasons });

  if (current.draft && draftHash(current.draft) !== order.draft_hash) {
    db.transaction(() => {
      updateOrderStatus(db, { orderId, status: "rejected", approvalStatus: "rejected" });
      insertOrderEvent(db, { orderId, event: "rejected", detail: { reason: "Draft hash changed" } });
      addInbox(db, {
        kind: "order_rejected", text: `Order ${order.client_order_id} approval failed: draft hash changed`,
      });
    });
    return deferred(["Draft hash changed"]);
  }
  const draft = current.draft ?? storedDraft(order);

  if (current.context) {
    const gate = gateCheck(draft, order.ticker, current.context);
    if (!gate.allowed) {
      db.transaction(() => {
        updateOrderStatus(db, { orderId, status: "deferred", approvalStatus: "rejected" });
        insertOrderEvent(db, { orderId, event: "risk_gate_blocked", detail: { reasons: gate.reasons } });
      });
      return deferred(gate.reasons);
    }
  }

  db.transaction(() => {
    updateOrderStatus(db, { orderId, status: "submitting", approvalStatus: "approved" });
    insertOrderEvent(db, { orderId, event: "approved" });
    db.eventLog?.append({
      type: "order.approved", subject: `order:${orderId}`,
      payload: { order_id: orderId, status: "approved" }, actor: "order_flow",
    });
  });
  return submitOrder(flow, orderId, draft, order.side);
}

/** Rejects an order of the approval queue and tells the PM why. The caller holds the lock. */
export function reject(flow: OrderFlow, orderId: number, reason = ""): Outcome {
  const { db } = flow;
  const order = getOrder(db, orderId);
  if (!order) return outcome({ status: "deferred", reasons: [`Order ${orderId} not found`] });
  if (order.approval_status !== "pending") {
    return outcome({ status: "deferred", order_id: orderId, reasons: [`Order ${orderId} is not pending approval`] });
  }

  const ts = nowText(flow);
  const why = reason || "User rejected order";
  db.transaction(() => {
    updateOrderStatus(db, { orderId, status: "rejected", approvalStatus: "rejected" });
    insertOrderEvent(db, { orderId, event: "rejected", detail: { reason: why }, ts });
    addInbox(db, { kind: "order_rejected", text: `Order ${order.client_order_id} rejected: ${why}`, ts });
    db.eventLog?.append({
      type: "order.rejected", subject: `order:${orderId}`,
      payload: { order_id: orderId, reason: why }, actor: "order_flow",
    });
    appendMessage(db, {
      chatId: getOrCreateChat(db, "portfolio_manager", order.ticker),
      author: "system",
      text: `Auto-deferred: order rejected. Reason: ${why}`,
      kind: "original",
      ts,
    });
  });
  return outcome({ status: "deferred", order_id: orderId, reasons: [why] });
}

/** Expires every order still pending at the end of the session; returns their ids. The caller holds the lock. */
export function expirePending(flow: OrderFlow, now?: string): number[] {
  const { db } = flow;
  const ts = now || nowText(flow);
  const rows = db.all<OrderRow>("SELECT * FROM orders WHERE approval_status = 'pending'");
  return rows.map(({ id, ticker, client_order_id }) => {
    db.transaction(() => {
      updateOrderStatus(db, { orderId: id, status: "expired", approvalStatus: "expired" });
      insertOrderEvent(db, {
        orderId: id, event: "expired", detail: { reason: "Pending order expired at end of session" }, ts,
      });
      addInbox(db, {
        kind: "order_expired", text: `Pending order ${client_order_id} for ${ticker} expired at end of session`, ts,
      });
    });
    return id;
  });
}

/**
 * Sends the queued orders, whatever the market state (the broker holds them until the session), keeping only
 * the newest one per (ticker, side). The caller holds the lock.
 */
export async function releaseQueued(flow: OrderFlow): Promise<Outcome[]> {
  const { db } = flow;
  if (isHalted(db)) return [];
  const newest = new Map<string, OrderRow>();
  const older: number[] = [];
  for (const row of db.all<OrderRow>("SELECT * FROM orders WHERE status = 'queued' ORDER BY id ASC")) {
    const key = `${row.ticker}|${row.side}`;
    const previous = newest.get(key);
    if (previous) older.push(previous.id);
    newest.set(key, row);
  }
  const ts = nowText(flow);
  db.transaction(() => {
    for (const id of older) {
      updateOrderStatus(db, { orderId: id, status: "superseded" });
      insertOrderEvent(db, {
        orderId: id, event: "superseded", detail: { reason: "Duplicate queued order superseded by newer one" }, ts,
      });
    }
  });
  const outcomes: Outcome[] = [];
  for (const row of newest.values()) {
    outcomes.push(await submitOrder(flow, row.id, storedDraft(row), row.side));
  }
  return outcomes;
}
