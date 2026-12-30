/** Turns the timeline read into the rows and alert rules that the Timeline block draws. */
import { Link } from "react-router-dom"
import type { TimelineEvent, TimelineRule } from "@/ds/blocks/timeline"
import { resolveActor } from "@/ds/identity/agent-avatar"
import type { ReadAnswer } from "@/lib/runtime/client"
import { isSymbol, parseTs } from "@/lib/format"
import { STATUS_LABEL } from "@/lib/orders"
import { ChangeTask } from "@/app/timeline/change-task"
import { instrumentPath, settingsPath } from "@/app/routes"

type TimelineRead = ReadAnswer<"timeline">
type PastEvent = TimelineRead["past"][number]
type PlannedItem = TimelineRead["planned"][number]
type ArmedRule = TimelineRead["armed"][number]

/** Who put a task in the queue, in the words of the source filter (DECISIONS AG4). */
const SOURCE: Record<string, { group: string; label: string }> = {
  agent: { group: "Agents", label: "Scheduled by an agent" },
  market_message: { group: "Agents", label: "Message from the Market Analyst" },
  alert_price: { group: "Rules", label: "Price alert" },
  alert_earnings: { group: "Rules", label: "Earnings alert" },
  alert_calendar: { group: "Rules", label: "Macro alert" },
  alert_market: { group: "Rules", label: "Market shock alert" },
  trade_review: { group: "Schedule", label: "Review of a closed trade" },
  fixed_base: { group: "Schedule", label: "Fixed schedule" },
  recovery: { group: "Schedule", label: "Restarted after an interruption" },
  manual: { group: "You", label: "Added by you" },
}
/** How an analysis ended, from the stored outcome. */
export const OUTCOME: Record<string, string> = { accepted: "Order accepted", deferred: "Deferred by the Portfolio Manager", auto_deferred: "Closed without a trade", interrupted: "Interrupted" }
/** Why a position was closed, from the stored exit reason. */
export const EXIT: Record<string, string> = { tp: "Target reached", sl: "Stop hit", pm_sell: "Sold", expired: "Expired", reconciled_unknown: "Found closed at the broker" }

/** The instrument an item is about. The Market Analyst's tasks are about a theme ("Macro"), not an instrument. */
function tagOf({ ticker, agent, source }: PastEvent | PlannedItem) {
  if (!ticker || !isSymbol(ticker) || agent === "market_analyst" || source === "alert_calendar") return undefined
  return { label: ticker, link: <Link to={instrumentPath(ticker)} /> }
}
/** "Buy", "Sell" or just "Order". */
const side = (s: string | null) => (s === "sell" ? "Sell" : s === "buy" ? "Buy" : "Order")

/** One stored event as a row; null for a type the timeline does not show. */
function pastEvent(e: PastEvent): TimelineEvent | null {
  const ts = parseTs(e.ts)
  if (ts === null) return null
  const on = e.ticker ? ` on ${e.ticker}` : ""
  const base = { id: `e${e.id}`, ts, tag: tagOf(e) }
  const src = e.source ? SOURCE[e.source] : undefined
  switch (e.type) {
    case "task.delivered":
      return { ...base, kind: src?.group === "Rules" ? "alert" : "task", title: e.reason ?? `Task${on}`, detail: src?.label, source: src?.group, actor: e.agent ?? undefined, status: { label: "Delivered", tone: "outline" } }
    case "task.merged":
      return { ...base, kind: "task", title: e.reason ?? `Task${on}`, detail: "Joined to another task on the same instrument", source: src?.group, status: { label: "Merged", tone: "muted" } }
    case "task.moved":
      return { ...base, kind: "task", title: e.reason ?? `Task${on}`, detail: "Its time was changed", source: src?.group, status: { label: "Moved", tone: "outline" } }
    case "task.cancelled":
      return { ...base, kind: "task", title: e.reason ?? `Task${on}`, source: src?.group, status: { label: "Cancelled", tone: "muted" } }
    case "cycle.closed":
      return { ...base, kind: "analysis", title: `Analysis #${e.cycle_id ?? "?"}${on}`, detail: e.status ? OUTCOME[e.status] ?? e.status : undefined, status: e.status === "interrupted" ? { label: "Interrupted", tone: "warning" } : undefined }
    case "proposal.submitted":
      return { ...base, kind: "decision", title: `Proposal${on}`, detail: e.reason ?? undefined, actor: e.actor ?? undefined }
    case "proposal.decided":
      return { ...base, kind: "decision", title: `Proposal${on} ${e.status ?? "decided"}`, detail: e.reason ?? undefined, actor: e.actor ?? undefined }
    case "order.created":
      return { ...base, kind: "order", highlight: true, title: `${side(e.side)}${on ? ` ${e.ticker}` : ""}: order #${e.order_id ?? "?"} created`, detail: e.reason ?? undefined }
    case "order.approved":
      return { ...base, kind: "order", highlight: true, title: `Order #${e.order_id ?? "?"}${on} approved`, status: { label: "Approved", tone: "success" } }
    case "order.rejected":
      return { ...base, kind: "order", highlight: true, title: `Order #${e.order_id ?? "?"}${on} rejected`, detail: e.reason ?? undefined, status: { label: "Rejected", tone: "destructive" } }
    case "order.status_changed":
      return { ...base, kind: "order", highlight: true, title: `Order #${e.order_id ?? "?"}${on}`, status: e.status ? { label: STATUS_LABEL[e.status] ?? e.status, tone: e.status === "filled" ? "success" : "outline" } : undefined }
    case "trade.opened":
      return { ...base, kind: "order", highlight: true, title: `Position${on} opened` }
    case "trade.reduced":
      return { ...base, kind: "order", highlight: true, title: `Position${on} reduced` }
    case "trade.closed":
      return { ...base, kind: "order", highlight: true, title: `Position${on} closed`, detail: e.status ? EXIT[e.status] ?? e.status : undefined }
    case "trade.reviewed":
      return { ...base, kind: "lesson", title: `Trade${on} reviewed`, detail: e.status ? `Decision: ${e.status.replace("_", " ")}` : undefined, actor: e.actor ?? undefined }
    case "halt.changed":
      return { ...base, kind: "system", title: e.halted === null ? "Trading state changed" : e.halted ? "Trading halted" : "Trading resumed", detail: e.reason ?? undefined, status: e.halted ? { label: "Halted", tone: "destructive" } : undefined }
    case "runtime.started":
      return { ...base, kind: "system", title: "Runtime started" }
    case "runtime.stopped":
      return { ...base, kind: "system", title: "Runtime stopped" }
    default:
      return null
  }
}

/** One thing with a future time as a row. */
function plannedEvent(p: PlannedItem, now: number): TimelineEvent | null {
  const ts = parseTs(p.ts)
  if (ts === null) return null
  const base = { id: p.id, ts, planned: true, tag: tagOf(p) }
  if (p.type === "order_expiry") return { ...base, kind: "order", highlight: true, title: p.reason ?? "Order expires", status: { label: "Waiting for you", tone: "warning" } }
  if (p.type !== "task") return { ...base, kind: "market", title: p.reason ?? "Market event", detail: p.type === "earnings" ? "Earnings date" : "Macro release", source: "Calendar" }
  const src = p.source ? SOURCE[p.source] : undefined
  const status = p.attempts > 0 ? { label: `Retry ${p.attempts}`, tone: "warning" as const } : ts <= now ? { label: "Due, waiting to start", tone: "warning" as const } : { label: "Queued", tone: "outline" as const }
  return { ...base, kind: src?.group === "Rules" ? "alert" : "task", title: p.reason ?? "Task", detail: [src?.label, p.agent ? `for the ${resolveActor(p.agent).name}` : null].filter(Boolean).join(", "), source: src?.group, actor: p.agent ?? undefined, status, action: <ChangeTask task={p} /> }
}

/** The words joined as "a, b or c". */
const and = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`)

/** One alert rule in force, with its condition in words. */
function rule(r: ArmedRule): TimelineRule {
  const on = r.settings.enabled
  const link = <Link to={settingsPath("alerts")} />
  if (r.kind === "price") {
    const s = r.settings
    return { id: r.kind, title: "Price alert", on, tickers: r.tickers, link, condition: `At each bar close in market hours: a move of ${s.atr_k}× ATR, volume ${s.volume_multiplier}× the usual, an opening gap of ${s.gap_g}× ATR, or a price within ${s.level_distance_d}× ATR of entry, stop or target.` }
  }
  if (r.kind === "market") {
    const moves = Object.entries(r.settings.thresholds).map(([fund, move]) => `${fund} moves ${move * 100}%`)
    return { id: r.kind, title: "Market shock alert", on, tickers: [], condition: `Every hour of the session: ${and(moves)} from the previous close, up or down. It wakes the Market Analyst.` }
  }
  if (r.kind === "earnings") return { id: r.kind, title: "Earnings alert", on, tickers: r.tickers, link, condition: `A held company reports within ${r.settings.window_days} trading days.` }
  const s = r.settings
  const words = s.keywords.split(",").map((w) => w.trim()).filter(Boolean)
  return { id: r.kind, title: "Macro alert", on, tickers: [], link, condition: `${s.lead_minutes} minutes before a release in ${s.countries || "any country"} that names ${and(words) || "anything"}. It joins the queue once the calendar publishes the date.` }
}

/** The timeline read as the shared Timeline block draws it. */
export function timelineView(read: TimelineRead, now: number): { events: TimelineEvent[]; rules: TimelineRule[] } {
  const events = [...read.planned.map((p) => plannedEvent(p, now)), ...read.past.map(pastEvent)].filter((e): e is TimelineEvent => !!e)
  return { events, rules: read.armed.map(rule) }
}
