/** Sending accepted drafts to the broker, one active entry order per ticker and side. */
import { randomUUID } from "node:crypto";

import type { Order } from "../brokers/types.ts";
import { errorText, logger } from "../log.ts";
import {
  getOrder, getOrderByClientId, insertOrder, insertOrderEvent, updateOrderStatus, type OrderRow,
} from "../storage/office/orders.ts";
import { draftHash, type OrderDraft } from "./order-draft.ts";
import {
  gateOrderFor, isExplicitRejection, moveOrder, nowText, outcome, type Outcome, type OrderFlow, type RiskContext,
} from "./order-types.ts";
import { evaluateRiskGate, type RiskGateResult } from "./risk-gate.ts";
import { isLiveTakeProfit, submitSell } from "./sell-submission.ts";
import { isHalted } from "./system-halt.ts";

const log = logger("execution.order-submission");

export type AcceptedOrder = {
  ticker: string;
  action: string;
  draft: OrderDraft;
  context: RiskContext;
  /** Our idempotency id; a new one is made when absent. */
  clientOrderId?: string;
  proposalId?: number | null;
};

/** Judges a draft; a draft or a portfolio the gate cannot read is refused too. */
export function gateCheck(draft: OrderDraft, ticker: string, context: RiskContext): RiskGateResult {
  try {
    const sector = context.portfolio.sectorMap.get(ticker.toUpperCase()) ?? "";
    return evaluateRiskGate(gateOrderFor(draft, sector), context.portfolio, context.limits, context.conditions);
  } catch (error) {
    log.warning(`Risk Gate could not judge the order on ${ticker}: ${errorText(error)}`);
    return { allowed: false, reasons: [errorText(error)] };
  }
}

/**
 * Passes an order accepted by the PM through the halt, the Risk Gate and the approval queue, then sends it.
 * The caller holds the lock.
 */
export async function processAcceptedOrder(flow: OrderFlow, accepted: AcceptedOrder): Promise<Outcome> {
  const { db } = flow;
  const { ticker, action, draft, context } = accepted;
  if (isHalted(db)) {
    return outcome({ status: "deferred", reasons: ["System is halted: all order submissions blocked"], action });
  }
  const gate = gateCheck(draft, ticker, context);
  if (!gate.allowed) return outcome({ status: "deferred", reasons: gate.reasons, action });

  const hash = draftHash(draft);
  const clientOrderId = accepted.clientOrderId ||
    `ord-${ticker.toLowerCase()}-${draft.side}-${hash.slice(0, 8)}-${randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const existing = getOrderByClientId(db, clientOrderId);
  if (existing) return submitOrder(flow, existing.id, draft, action);

  // One active entry order per (ticker, side): deduplicate or replace.
  const active = findActiveOrder(flow, ticker, draft.side);
  if (active) {
    let sameDraft = active.draft_hash === hash;
    if (sameDraft && draft.side === "sell" && ["submitted", "submitting"].includes(active.status)) {
      try {
        sameDraft = await isLiveTakeProfit(flow, active);
      } catch (error) {
        log.warning(`Sell ${active.client_order_id} unreadable at the broker: ${errorText(error)}`);
        return outcome({
          status: "deferred", order_id: active.id,
          reasons: [`Earlier sell unknown, broker unreadable: ${errorText(error)}`], action,
        });
      }
    }
    if (sameDraft) {
      return outcome({
        status: active.status, order_id: active.id, client_order_id: active.client_order_id,
        broker_order_id: active.broker_order_id, action,
      });
    }
    // A sell already sent is part of the bracket: cancelling it would remove the stop too, so submitSell
    // moves it instead.
    if (draft.side === "buy" || ["pending", "queued"].includes(active.status)) {
      const refused = await replaceActiveOrder(flow, active, action, clientOrderId);
      if (refused) return refused;
    }
  }

  const manual = flow.approvalMode === "manual";
  const symbol = ticker.toUpperCase();
  const orderId = db.transaction(() => {
    const approvalStatus = manual ? "pending" : "auto";
    const id = insertOrder(db, {
      ticker: symbol, side: draft.side, draft: draft.text, draftHash: hash, approvalStatus,
      clientOrderId, status: "pending", createdTs: nowText(flow), proposalId: accepted.proposalId,
    });
    insertOrderEvent(db, { orderId: id, event: "created", detail: { approval_status: approvalStatus, draft_hash: hash } });
    db.eventLog?.append({
      type: "order.created",
      subject: `order:${id}`,
      payload: {
        order_id: id, ticker: symbol, side: draft.side,
        status: manual ? "pending_approval" : "pending", client_order_id: clientOrderId,
      },
      actor: "order_flow",
    });
    return id;
  });
  if (manual) return outcome({ status: "pending", order_id: orderId, client_order_id: clientOrderId, action });
  return submitOrder(flow, orderId, draft, action);
}

/** The newest order of (ticker, side) that is still an open intention, at the broker or locally. */
function findActiveOrder(flow: OrderFlow, ticker: string, side: string): OrderRow | null {
  return flow.db.get<OrderRow>(
    "SELECT * FROM orders WHERE ticker = ? AND side = ? " +
      "AND status IN ('pending', 'submitted', 'submitting', 'queued') ORDER BY id DESC LIMIT 1",
    ticker.toUpperCase(), side,
  ) ?? null;
}

/**
 * Cancels an unfilled order and marks it superseded. Returns a deferred outcome, and changes nothing, when
 * the old order is partly filled, unknown at the broker or cannot be cancelled.
 */
async function replaceActiveOrder(
  flow: OrderFlow, active: OrderRow, action: string, clientOrderId: string,
): Promise<Outcome | null> {
  const { db, broker } = flow;
  let brokerId = active.broker_order_id;
  /** The result for a request that is not sent, with the reason. */
  const refused = (reason: string) => outcome({ status: "deferred", order_id: active.id, reasons: [reason], action });

  if (!brokerId && active.status === "submitting") {
    // Its outcome was unknown when it was sent: the broker may have it.
    try {
      brokerId = (await broker.findByClientId(active.client_order_id))?.id ?? null;
    } catch (error) {
      log.warning(`Cannot look for order ${active.client_order_id} before replacing it: ${errorText(error)}`);
      return refused("Existing order state unknown at the broker; refusing to replace");
    }
  }
  if (brokerId) {
    let order: Order | null = null;
    try {
      order = await broker.getOrder(brokerId);
    } catch (error) {
      log.warning(`Cannot read order ${brokerId} before replacing it: ${errorText(error)}`);
    }
    // An unreadable or unknown order is never read as "unfilled".
    if (!order) return refused("Existing order state unknown at the broker; refusing to replace");
    if (order.filled_quantity.gt(0)) return refused("Existing order is partially filled; refusing to replace");
    try {
      await broker.cancel(brokerId);
    } catch (error) {
      log.warning(`Broker cancel failed for order ${brokerId}: ${errorText(error)}`);
      return refused("Broker cancel failed for existing order");
    }
  }

  db.transaction(() => {
    if (!moveOrder(db, active.id, active.status, "superseded")) return;
    insertOrderEvent(db, {
      orderId: active.id,
      event: "superseded",
      detail: { reason: "Replaced by new order for same ticker+side", replaced_by_client_order_id: clientOrderId },
      ts: nowText(flow),
    });
  });
  return null;
}

/** The order the broker has under our id; `null` also when it cannot be read. */
async function findAtBroker(flow: OrderFlow, clientOrderId: string, when: string): Promise<Order | null> {
  try {
    return await flow.broker.findByClientId(clientOrderId);
  } catch (error) {
    log.warning(`Order ${clientOrderId} not readable ${when}: ${errorText(error)}`);
    return null;
  }
}

/** Sends a stored order to the broker. The caller holds the lock. */
export async function submitOrder(flow: OrderFlow, orderId: number, draft: OrderDraft, action: string): Promise<Outcome> {
  const { db, broker } = flow;
  const order = getOrder(db, orderId)!;
  const clientOrderId = order.client_order_id;
  /** The result of the order being submitted, with the given status. */
  const result = (status: string, fields: Partial<Outcome> = {}) =>
    outcome({ status, order_id: orderId, client_order_id: clientOrderId, action, ...fields });
  /** Marks the order as deferred because the system is halted. */
  const blocked = () => {
    db.transaction(() => {
      updateOrderStatus(db, { orderId, status: "deferred" });
      insertOrderEvent(db, { orderId, event: "blocked", detail: { reason: "System is halted" } });
    });
    return result("deferred", { reasons: ["System is halted"] });
  };
  if (isHalted(db)) return blocked();

  // The broker may already have it (a retry after a crash). Its fills and cancellations are applied by the sync.
  const existing = await findAtBroker(flow, clientOrderId, "before sending it");
  if (existing) {
    db.transaction(() => {
      updateOrderStatus(db, { orderId, status: "submitted", brokerOrderId: existing.id });
      insertOrderEvent(db, {
        orderId, event: "reconciled", detail: { broker_order_id: existing.id, status: existing.status },
      });
    });
    return result("submitted", { broker_order_id: existing.id });
  }

  if (draft.side === "sell") return submitSell(flow, order, draft, action);

  // Buys go to the broker at any hour: it holds them until the next session.
  if (!draft.stop || !draft.takeProfit) throw new Error("Buy bracket order requires non-null stop and take_profit");
  if (isHalted(db)) return blocked(); // it may have halted while the broker answered
  if (!moveOrder(db, orderId, order.status, "submitting")) {
    return result("deferred", { reasons: [`Order ${orderId} changed while it was being sent`] });
  }

  /** The broker holds the order: record its id even if the status changed meanwhile. */
  const submitted = (brokerOrderId: string) => {
    db.transaction(() => {
      if (!moveOrder(db, orderId, "submitting", "submitted", brokerOrderId)) {
        log.warning(`Order ${clientOrderId} left "submitting" while the broker took it`);
        db.run("UPDATE orders SET broker_order_id = ? WHERE id = ?", brokerOrderId, orderId);
      }
      insertOrderEvent(db, { orderId, event: "submitted", detail: { broker_order_id: brokerOrderId } });
    });
    return result("submitted", { broker_order_id: brokerOrderId });
  };

  let brokerOrderId: string;
  try {
    brokerOrderId = await broker.submitBracket({
      client_order_id: clientOrderId,
      symbol: draft.symbol,
      side: draft.side,
      qty: draft.quantity,
      limit_price: draft.entry,
      take_profit: draft.takeProfit,
      stop_loss: draft.stop,
    });
  } catch (error) {
    log.error(`Broker submit failed for ${clientOrderId}`, error);
    const created = await findAtBroker(flow, clientOrderId, "after the failed submit");
    if (created) return submitted(created.id);
    const rejected = isExplicitRejection(error);
    db.transaction(() => {
      // An unknown outcome stays "submitting", without a broker id, for the sync to reconcile.
      if (rejected) moveOrder(db, orderId, "submitting", "rejected");
      insertOrderEvent(db, { orderId, event: "broker_error", detail: { error: errorText(error), rejected } });
    });
    if (rejected) return result("rejected", { reasons: [`Broker rejected: ${errorText(error)}`] });
    return result("submitting", { reasons: [`Broker submit outcome unknown: ${errorText(error)}`] });
  }
  return submitted(brokerOrderId);
}
