/** Types and small helpers shared by the modules of the order flow. */
import { BrokerRejected, type Broker, type LiveExits } from "../brokers/types.ts";
import { toIso, type Clock } from "../clock.ts";
import type { Mutex } from "../mutex.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import type { OrderDraft } from "./order-draft.ts";
import type { GateConditions, GateLimits, GateOrder, GatePortfolio } from "./risk-gate.ts";
import type { TradeManager } from "./trade-manager.ts";

export type ApprovalMode = "auto" | "manual";

/** The state of the order flow of one account. */
export type OrderFlow = {
  db: OfficeDb;
  broker: Broker;
  trades: TradeManager;
  approvalMode: ApprovalMode;
  clock: Clock;
  /** Taken by the entry points of order-flow.ts; not re-entrant. */
  lock: Mutex;
  /** Stops and targets seen at the broker by the last check, by ticker; empty when they could not be read. */
  liveExits: Map<string, LiveExits>;
  /** Trades whose shares were compared with the broker's order. */
  quantitiesChecked: Set<number>;
  /** Closed trades whose missing price was looked for. */
  exitsChecked: Set<number>;
  /** Time of the last check of the stops, in ms; null asks for a check at the next broker sync. */
  stopsCheckedAt: number | null;
};

/** What happened to an order. */
export type Outcome = {
  status: string; // "submitted", "submitting", "pending", "queued", "superseded", "deferred", "rejected", "expired"
  reasons: string[];
  order_id: number | null;
  client_order_id: string | null;
  broker_order_id: string | null;
  action: string;
};

/** An outcome with the absent fields filled in. */
export function outcome(fields: Partial<Outcome> & { status: string }): Outcome {
  return { reasons: [], order_id: null, client_order_id: null, broker_order_id: null, action: "", ...fields };
}

/** What the Risk Gate judges an order against, read by the caller at that moment. */
export type RiskContext = { portfolio: GatePortfolio; limits: GateLimits; conditions: GateConditions };

/**
 * Broker word -> orders.status. "submitted" means "sent and still live at the broker", whatever word the
 * broker uses for it; the exact word is kept in order_events.
 */
export const BROKER_STATUS_MAP: Record<string, string | undefined> = {
  new: "submitted",
  accepted: "submitted",
  pending_new: "submitted",
  submitted: "submitted",
  open: "submitted",
  partially_filled: "submitted",
  partial_fill: "submitted",
  replaced: "submitted",
  fill: "filled",
  filled: "filled",
  canceled: "cancelled",
  cancelled: "cancelled",
  expired: "expired",
  rejected: "rejected",
  done_for_day: "cancelled",
};

/** Whether the broker said no for good; any other failure leaves the outcome unknown. */
export function isExplicitRejection(error: unknown): boolean {
  return error instanceof BrokerRejected;
}

/**
 * The Risk Gate view of a draft. A buy needs a real stop and take profit: without them it throws, never a
 * placeholder. A sell closes an open position, so stop and target are set to the entry price.
 */
export function gateOrderFor(draft: OrderDraft, sector: string): GateOrder {
  const { symbol, side, quantity, entry } = draft;
  if (side !== "buy") return { symbol, side, quantity, entry, stop: entry, takeProfit: entry, sector };
  if (!draft.stop || !draft.takeProfit) throw new Error(`A buy of ${symbol} needs a stop and a take profit`);
  return { symbol, side, quantity, entry, stop: draft.stop, takeProfit: draft.takeProfit, sector };
}

/** The current time of the flow as stored text. */
export function nowText(flow: OrderFlow): string {
  return toIso(flow.clock());
}

/** Changes the status of an order only if it is still the one it was read with; false when it is not. */
export function moveOrder(
  db: OfficeDb, orderId: number, from: string, to: string, brokerOrderId: string | null = null,
): boolean {
  return db.run(
    "UPDATE orders SET status = ?, broker_order_id = COALESCE(?, broker_order_id) WHERE id = ? AND status = ?",
    to, brokerOrderId, orderId, from,
  ).changes === 1;
}
