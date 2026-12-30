import { toNum } from "./format";
import type { ReadAnswer } from "./runtime/client";

export type Order = ReadAnswer<"orders">[number];

/** The figures of an order: the read already has the prices; risk, size in dollars and R:R come from its draft. */
export function orderFigures(o: Order) {
  const { limit_price: entry, stop_loss: stop, take_profit: tp, draft_json: draft } = o;
  const qty = o.qty || null;
  const rr =
    toNum(draft.risk_reward) ??
    (entry !== null && stop !== null && tp !== null && entry !== stop ? Math.abs(tp - entry) / Math.abs(entry - stop) : null);
  const risk = toNum(draft.risk_amount) ?? (entry !== null && stop !== null && qty !== null ? Math.abs(entry - stop) * qty : null);
  const notional = toNum(draft.notional) ?? (entry !== null && qty !== null ? entry * qty : null);
  return { qty, entry, stop, tp, rr, risk, notional };
}

export type OrderBucket = "pending" | "open" | "done";

const OPEN = new Set(["submitted", "open", "queued", "accepted", "new", "partially_filled", "deferred", "pending_new"]);

/** Where an order stands: waiting for approval, still alive, or over. */
export function orderBucket(o: Order): OrderBucket {
  if (o.approval_status === "pending" && o.status === "pending") return "pending";
  if (OPEN.has(o.status) || o.status === "pending") return "open";
  return "done";
}

/** Words the broker uses for an order that is still alive; "held" is a stop linked to a target. */
export const WORKING_AT_BROKER = new Set(["new", "accepted", "held", "partially_filled", "pending_new", "pending_replace", "accepted_for_bidding"]);

export const STATUS_LABEL: Record<string, string> = {
  pending: "Pending",
  submitted: "Submitted",
  open: "Open",
  queued: "Queued",
  deferred: "Deferred",
  filled: "Filled",
  partially_filled: "Partially filled",
  cancelled: "Cancelled",
  canceled: "Cancelled",
  rejected: "Rejected",
  expired: "Expired",
};
