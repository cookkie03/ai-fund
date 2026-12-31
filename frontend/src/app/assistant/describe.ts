import { fmtMoney, fmtPrice, fmtQty, toNum } from "@/lib/format"
import type { ReadAnswer } from "@/lib/runtime/client"

/** An action the Assistant proposed. */
type BridgeAction = ReadAnswer<"bridge_actions">[number]

/** The value as text, or null when there is none. */
const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v))

/** The command an Assistant action would run, in words. */
export function actionTitle(a: BridgeAction): string {
  const p = a.payload
  const t = str(p.ticker)?.toUpperCase()
  switch (a.command) {
    case "approve_order":
      return `Approve order #${str(p.order_id) ?? "?"}`
    case "reject_order":
      return `Reject order #${str(p.order_id) ?? "?"}`
    case "close_position":
      return toNum(p.qty) === null ? `Close the ${t ? t + " " : ""}position` : `Reduce ${t ?? "the position"} by ${fmtQty(p.qty)} shares`
    case "modify_exit":
      return `Modify stop and target of ${t ?? "a position"}`
    case "decide_proposal": {
      const verb = { accept: "Accept", defer: "Postpone", reject: "Reject", ask: "Ask about" }[String(p.action)] ?? "Decide on"
      return `${verb} proposal #${str(p.proposal_id) ?? "?"}`
    }
    case "halt":
      return "Halt trading"
    case "resume":
      return "Resume trading"
    case "update_risk_limits":
      return "Change the risk limits"
    default:
      return a.summary || a.command
  }
}

/** The primary's label: the verb of what will happen. */
export function confirmLabel(a: BridgeAction): string {
  switch (a.command) {
    case "approve_order":
      return "Confirm and approve"
    case "reject_order":
      return "Confirm rejection"
    case "close_position":
      return toNum(a.payload.qty) === null ? "Confirm close" : "Confirm reduction"
    case "modify_exit":
      return "Confirm change"
    case "decide_proposal":
      return "Confirm decision"
    case "halt":
      return "Confirm Halt"
    case "resume":
      return "Confirm resume"
    case "update_risk_limits":
      return "Confirm and apply"
    default:
      return "Confirm"
  }
}

/** Commands that send or change orders: Halt suspends them. */
export const ORDER_COMMANDS = new Set(["approve_order", "close_position", "modify_exit", "decide_proposal"])

const LABEL: Record<string, string> = {
  order_id: "Order",
  ticker: "Instrument",
  qty: "Quantity",
  stop_price: "Stop",
  target_price: "Target",
  proposal_id: "Proposal",
  action: "Decision",
  reason: "Reason",
  cancel_open: "Cancel open orders",
  sizing_fraction: "Sizing",
  next_check_date: "Next check",
  quantity: "Quantity",
  price: "Price",
  value: "Value",
  realized_pnl: "Realized P&L",
  risk_amount: "Risk",
  new_risk: "New risk",
  risk_reward: "R:R",
  rr: "R:R",
  remaining_qty: "Remaining",
}

const DECISION: Record<string, string> = { accept: "Accept", defer: "Postpone", reject: "Reject", ask: "Ask" }

/** The name of a field of an action, in words. */
export function fieldLabel(k: string) {
  return LABEL[k] ?? k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())
}

/** A field of an action, formatted by what its name says it is (money, price, quantity...). */
export function fieldValue(key: string, v: unknown): string {
  if (v === null || v === undefined) return key === "qty" ? "the whole position" : "—"
  if (typeof v === "boolean") return v ? "yes" : "no"
  if (key === "action") return DECISION[String(v)] ?? String(v)
  if (key.endsWith("_fraction") || key === "fraction") return `${((toNum(v) ?? 0) * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`
  if (/pnl|value|amount|risk$|new_risk/.test(key)) return fmtMoney(v, { sign: /pnl/.test(key) })
  if (/price|^stop|^target/.test(key)) return `$${fmtPrice(v)}`
  if (key === "rr" || key === "risk_reward") return (toNum(v) ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (/qty|quantity/.test(key)) return fmtQty(v)
  if (typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${fieldLabel(k)} ${fieldValue(k, x)}`).join(" · ")
  return String(v)
}

/** Payload and preview as label/value rows for the action card. */
export function actionRows(a: BridgeAction): [string, string][] {
  const detail = a.preview?.detail
  const data = { ...a.payload, ...(typeof detail === "object" ? detail : {}) }
  return Object.entries(data)
    .filter(([k]) => k !== "confirm" && k !== "dry_run" && k !== "ticker")
    .slice(0, 8)
    .map(([k, v]) => [fieldLabel(k), fieldValue(k, v)])
}
