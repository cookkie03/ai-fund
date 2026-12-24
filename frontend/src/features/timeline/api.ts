import { arr, num, obj, str, strs, exposed, type Row, type Sourced } from "@/lib/runtime/contract-read"
import type { RuntimeClient } from "@/lib/runtime/client"

/** A stored event: it happened, at `ts`. */
export type PastEvent = {
  id: number
  ts: string
  type: string
  actor: string | null
  ticker: string | null
  agent: string | null
  source: string | null
  reason: string | null
  status: string | null
  halted: boolean | null
  order_id: number | null
  side: string | null
  cycle_id: number | null
}

/** A scheduled task (at its next attempt) or a published macro or earnings date. */
export type PlannedItem = {
  id: string
  ts: string
  type: "task" | "macro" | "earnings" | "order_expiry"
  ticker: string | null
  agent: string | null
  source: string | null
  reason: string | null
  attempts: number
}

/** An alert rule in force. It has no time: nobody knows when its condition will be met. */
export type ArmedRule = { kind: (typeof RULE_KINDS)[number]; tickers: string[]; settings: Row }
const RULE_KINDS = ["price", "earnings", "calendar", "market"] as const

/** `GET /v1/read/timeline?ticker=&agent=&limit=` */
export type TimelineRead = { past: PastEvent[]; planned: PlannedItem[]; armed: ArmedRule[] }

export function fetchTimeline(client: RuntimeClient, params: { ticker?: string; agent?: string }): Promise<Sourced<TimelineRead>> {
  return exposed(
    async () => {
      const d = (await client.read<Row>("timeline", params)) ?? {}
      return {
        past: arr(d.past).map((r) => ({
          id: num(r.id) ?? 0,
          ts: str(r.ts) ?? "",
          type: str(r.type) ?? "",
          actor: str(r.actor),
          ticker: str(r.ticker),
          agent: str(r.agent),
          source: str(r.source),
          reason: str(r.reason),
          status: str(r.status),
          halted: r.halted === null || r.halted === undefined ? null : !!r.halted,
          order_id: num(r.order_id),
          side: str(r.side),
          cycle_id: num(r.cycle_id),
        })),
        planned: arr(d.planned).map((r) => ({
          id: str(r.id) ?? "",
          ts: str(r.ts) ?? "",
          type: r.type === "macro" || r.type === "earnings" || r.type === "order_expiry" ? r.type : "task",
          ticker: str(r.ticker),
          agent: str(r.agent),
          source: str(r.source),
          reason: str(r.reason),
          attempts: num(r.attempts) ?? 0,
        })),
        armed: arr(d.armed).flatMap((r) => RULE_KINDS.filter((k) => k === r.kind).map((kind) => ({ kind, tickers: strs(r.tickers), settings: obj(r.settings) ?? {} }))),
      }
    },
    async () => ({ source: "unavailable", note: "The Runtime does not expose the timeline yet." }),
  )
}
