/**
 * The order flow of an account: the only door through which orders and positions change.
 *
 * Entry points, to be called from outside (each takes the order lock; never call one while holding it):
 * submitAcceptedOrder, approveOrder, rejectOrder, expirePendingOrders, releaseQueuedOrders, closeTradePosition,
 * changeExitLevels, haltTrading, applyUpdate, syncWithBroker, cancelBuysAtCheck, trailStop; and resumeTrading,
 * which takes no lock. The other modules of the flow hold the functions they run, which assume it is taken.
 */
import type { Broker, TradeUpdate } from "../brokers/types.ts";
import { systemClock, type Clock } from "../clock.ts";
import type { Decimal } from "../decimal.ts";
import { Mutex } from "../mutex.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import type { TradeRow } from "../storage/office/orders.ts";
import { applyBrokerUpdate, cancelOrdersAtHalt, cancelUnfilledBuys, syncBrokerOrders } from "./broker-sync.ts";
import { approve, expirePending, reject, releaseQueued } from "./order-approvals.ts";
import type { OrderDraft } from "./order-draft.ts";
import { processAcceptedOrder, type AcceptedOrder } from "./order-submission.ts";
import type { ApprovalMode, Outcome, OrderFlow, RiskContext } from "./order-types.ts";
import { changeLevels, closePosition, type CloseInput, type ExitResult, type LevelsInput } from "./position-exits.ts";
import { haltSystem, resumeSystem } from "./system-halt.ts";
import { onPrice } from "./trade-exits.ts";
import type { TradeManager } from "./trade-manager.ts";
import type { TrailingResult } from "./trailing.ts";

/** Builds the order flow of an account; the state it keeps in memory can all be read again. */
export function createOrderFlow(options: {
  db: OfficeDb;
  broker: Broker;
  trades: TradeManager;
  approvalMode?: ApprovalMode;
  clock?: Clock;
}): OrderFlow {
  const { db, broker, trades, approvalMode = "auto", clock = systemClock } = options;
  return {
    db, broker, trades, approvalMode, clock, lock: new Mutex(),
    liveExits: new Map(), quantitiesChecked: new Set(), exitsChecked: new Set(), stopsCheckedAt: null,
  };
}

/** Sends an order accepted by the PM, or queues it for approval. */
export function submitAcceptedOrder(flow: OrderFlow, accepted: AcceptedOrder): Promise<Outcome> {
  return flow.lock.run(() => processAcceptedOrder(flow, accepted));
}

/** Approves a pending order. */
export function approveOrder(
  flow: OrderFlow, orderId: number, current?: { draft?: OrderDraft; context?: RiskContext },
): Promise<Outcome> {
  return flow.lock.run(() => approve(flow, orderId, current));
}

/** Rejects a pending order. */
export function rejectOrder(flow: OrderFlow, orderId: number, reason?: string): Promise<Outcome> {
  return flow.lock.run(() => reject(flow, orderId, reason));
}

/** Expires the orders still pending at the end of the session. */
export function expirePendingOrders(flow: OrderFlow, now?: string): Promise<number[]> {
  return flow.lock.run(() => expirePending(flow, now));
}

/** Sends the queued orders. */
export function releaseQueuedOrders(flow: OrderFlow): Promise<Outcome[]> {
  return flow.lock.run(() => releaseQueued(flow));
}

/** Sells all or part of a position, as the user asked. */
export function closeTradePosition(
  flow: OrderFlow, trade: TradeRow, input: CloseInput, actor: string,
): Promise<ExitResult> {
  return flow.lock.run(() => closePosition(flow, trade, input, actor));
}

/** Changes the stop or target of a position, as the user asked. */
export function changeExitLevels(
  flow: OrderFlow, trade: TradeRow, input: LevelsInput, actor: string,
): Promise<ExitResult> {
  return flow.lock.run(() => changeLevels(flow, trade, input, actor));
}

/**
 * Stops trading at once, then cancels the open orders when the lock is free: an order being sent right now is
 * cancelled after it. Never await it from a section that holds the lock.
 */
export function haltTrading(flow: OrderFlow, cancelOpen = true): Promise<void> {
  return haltSystem(flow.db, { cancelOpen, cancelOrders: () => flow.lock.run(() => cancelOrdersAtHalt(flow)) });
}

/** Allows trading again. It does not wait for the lock: queued, it could undo a halt asked after it. */
export function resumeTrading(flow: OrderFlow): void {
  resumeSystem(flow.db);
}

/** Applies an update of the broker's stream. */
export function applyUpdate(flow: OrderFlow, update: TradeUpdate): Promise<void> {
  return flow.lock.run(() => applyBrokerUpdate(flow, update));
}

/** Aligns orders and trades with the broker; returns the ids of the orders that changed. */
export function syncWithBroker(flow: OrderFlow): Promise<number[]> {
  return flow.lock.run(() => syncBrokerOrders(flow));
}

/** Ends the unfilled buys past their scheduled check. */
export function cancelBuysAtCheck(flow: OrderFlow, now: string): Promise<void> {
  return flow.lock.run(() => cancelUnfilledBuys(flow, now));
}

/** Trails the stop of an open trade on a new price. */
export function trailStop(flow: OrderFlow, ticker: string, price: Decimal.Value): Promise<TrailingResult | null> {
  return flow.lock.run(() => onPrice(flow.trades, ticker, price));
}
