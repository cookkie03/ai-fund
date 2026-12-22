import { useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import type { NeedItem } from "@/ds/blocks/needs-you"
import { DecideDialog, type Proposal as DsProposal } from "@/ds/blocks/proposals"
import { ReasonDialog } from "@/ds/blocks/reason-dialog"
import { useOrders, useCommand, CommandRefused } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { orderBucket, orderFigures } from "@/lib/orders"
import { fmtAge, fmtMoney, fmtPrice, fmtQty, parseTs } from "@/lib/format"
import { useProposals } from "@/features/dossier/hooks"
import { useBridgeActions, useBriefing } from "@/features/bridge/hooks"
import type { Proposal } from "@/features/dossier/types"
import { actionTitle, ORDER_COMMANDS } from "@/app/assistant/describe"
import { instrumentPath } from "@/app/routes"
import { useUi } from "@/app/ui-state"
import { useBridge } from "@/features/bridge/state"
import { MissingReads } from "./not-loaded"
import { okData, readFailed } from "./read"

const age = (ts: string | null | undefined) => fmtAge(parseTs(ts ?? null))

export function toDsProposal(p: Proposal): DsProposal {
  return {
    id: String(p.id),
    agent: p.agent,
    instrument: p.ticker,
    side: (p.direction ?? "").toLowerCase().startsWith("s") ? "Sell" : "Long",
    conviction: p.conviction ?? 0,
    size: p.sizing_fraction !== null ? `${(p.sizing_fraction * 100).toFixed(1)}%` : "—",
    rr: p.risk_reward ?? 0,
    waiting: age(p.submitted_ts),
  }
}

/** Everything that waits for the user, most urgent first, with its actions and the dialogs they open (Home, Decisions). */
export function useNeedsYou() {
  const { client, connection, health } = useRuntime()
  const qc = useQueryClient()
  const ui = useUi()
  const bridge = useBridge()
  const orders = useOrders()
  const proposals = useProposals({ status: "pending" })
  const actions = useBridgeActions("pending")
  const briefing = useBriefing()
  const [deciding, setDeciding] = useState<Proposal | null>(null)
  const [rejecting, setRejecting] = useState<number | null>(null)
  const unreachable = !connection.reachable && !connection.booting
  const halted = !!health?.halted
  const off = unreachable ? "Runtime unreachable" : null

  const approve = useCommand("approve_order", { success: "Order approved: it goes to the risk gate and the broker", invalidate: [["orders"], ["bridge"]] })
  const reject = useCommand("reject_order", { success: "Order rejected", invalidate: [["orders"], ["bridge"]] })
  const decide = useCommand("decide_proposal", { success: "Decision sent to the Portfolio Manager", invalidate: [["proposals"], ["bridge"]] })
  const actDecide = useMutation({
    mutationFn: async ({ id, decision }: { id: number; decision: "confirm" | "dismiss" }) => {
      const res = await client.command("bridge_action_decide", { action_id: id, decision, confirm: decision === "confirm" })
      if (!res.ok) throw new CommandRefused(res.reasons)
    },
    onError: (e) => toast.error("The Runtime refused the action", { description: e instanceof CommandRefused ? e.reasons.join(" · ") : String(e) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["bridge"] }),
  })
  const markSeen = useCommand("mark_briefing_seen", { invalidate: [["bridge", "briefing"]] })

  const items = useMemo<NeedItem[]>(() => {
    const out: (NeedItem & { _ts: number; _rank: number })[] = []
    for (const o of (orders.data ?? []).filter((o) => orderBucket(o) === "pending")) {
      const f = orderFigures(o)
      out.push({
        id: `o${o.id}`,
        kind: "approve",
        group: "approve",
        title: `${o.side.toLowerCase() === "sell" ? "Sell" : "Buy"} ${fmtQty(f.qty)} ${o.ticker}`,
        detail: [f.entry !== null ? `Entry $${fmtPrice(f.entry)}` : null, f.stop !== null ? `stop $${fmtPrice(f.stop)}` : null, f.risk !== null ? `risk ${fmtMoney(f.risk)}` : null].filter(Boolean).join(" · "),
        age: age(o.created_ts),
        actions: [
          { label: "Reject", onClick: () => setRejecting(o.id), disabled: off ?? false },
          { label: "Approve", onClick: () => approve.mutate({ order_id: o.id, confirm: true }), disabled: halted ? "Trading halted" : off ?? false },
        ],
        _ts: parseTs(o.created_ts) ?? 0,
        _rank: 1,
      })
    }
    for (const p of okData(proposals.data) ?? []) {
      out.push({
        id: `p${p.id}`,
        kind: "pm",
        group: "pm",
        title: `${p.ticker} · ${p.direction ?? "proposal"}${p.sizing_fraction !== null ? ` ${(p.sizing_fraction * 100).toFixed(1)}%` : ""}`,
        detail: [p.conviction !== null ? `conviction ${p.conviction.toFixed(2)}` : null, p.risk_reward !== null ? `R:R ${p.risk_reward.toFixed(1)}` : null, "waiting for the PM"].filter(Boolean).join(" · "),
        age: age(p.submitted_ts),
        actions: [
          { label: "Open", link: <Link to={instrumentPath(p.ticker)} /> },
          { label: "Decide", onClick: () => setDeciding(p), disabled: off ?? false },
        ],
        _ts: parseTs(p.submitted_ts) ?? 0,
        _rank: 2,
      })
    }
    for (const a of okData(actions.data) ?? []) {
      const blocked = ORDER_COMMANDS.has(a.command) && halted ? "Trading halted" : off
      out.push({
        id: `a${a.id}`,
        kind: "confirm",
        group: "confirm",
        title: actionTitle(a),
        detail: a.summary && a.summary !== actionTitle(a) ? a.summary : "Proposed by the Assistant",
        age: age(a.decided_ts),
        actions: [
          { label: "Cancel", onClick: () => actDecide.mutate({ id: a.id, decision: "dismiss" }), disabled: off ?? false },
          { label: "Confirm", onClick: () => actDecide.mutate({ id: a.id, decision: "confirm" }), disabled: blocked ?? false },
        ],
        _ts: Date.now(),
        _rank: 0,
      })
    }
    const b = okData(briefing.data)
    for (const it of b?.items ?? []) {
      if (["order_pending", "proposal_pending"].includes(it.type)) continue
      if (it.severity === "info" && !["alert", "agent_error", "halt"].includes(it.type)) continue
      out.push({
        id: `b${it.id}`,
        kind: it.severity === "critical" ? "critical" : it.severity === "attention" ? "review" : "info",
        group: "alerts",
        title: it.title,
        detail: it.detail ?? undefined,
        age: age(it.ts),
        actions: [
          { label: "Ask", onClick: () => { bridge.seedComposer(`About "${it.title}": `); ui.setAssistantOpen(true) } },
          { label: "Mark read", onClick: () => markSeen.mutate({ ts: it.ts }), disabled: off ?? false },
        ],
        _ts: parseTs(it.ts) ?? 0,
        _rank: it.severity === "critical" ? -1 : 3,
      })
    }
    // Most urgent first: critical, Assistant actions, orders to approve, proposals, other alerts; oldest first inside each.
    return out.sort((x, y) => x._rank - y._rank || x._ts - y._ts).map(({ _ts, _rank, ...rest }) => rest)
  }, [orders.data, proposals.data, actions.data, briefing.data, halted, off, approve, actDecide, markSeen, bridge, ui])

  const dialogs = (
    <>
      {deciding && (
        <DecideDialog
          p={toDsProposal(deciding)}
          open
          halted={halted}
          onOpenChange={(o) => !o && setDeciding(null)}
          onSubmit={({ action, reason, size, until }) => {
            const map = { accept: "accept", postpone: "defer", reject: "reject", ask: "ask" } as const
            const frac = size ? Number(String(size).replace(/[^0-9.]/g, "")) / 100 : NaN
            decide.mutate(
              { proposal_id: deciding.id, action: map[action], reason, confirm: true, ...(action === "accept" && Number.isFinite(frac) && frac > 0 ? { sizing_fraction: frac } : {}), ...(action === "postpone" && until ? { next_check_date: until.toISOString().slice(0, 10) } : {}) },
              { onSuccess: () => setDeciding(null) },
            )
          }}
        />
      )}
      <ReasonDialog
        open={rejecting !== null}
        onOpenChange={(o) => !o && setRejecting(null)}
        title="Reject this order?"
        description="The order is not sent. The reason goes to the Portfolio Manager, who weighs it at its next cycle."
        confirmLabel="Reject order"
        destructive
        busy={reject.isPending}
        onSubmit={(reason) => rejecting !== null && reject.mutate({ order_id: rejecting, reason }, { onSuccess: () => setRejecting(null) })}
      />
    </>
  )

  const reads = { orders, proposals, "Assistant actions": actions, alerts: briefing }
  const queries = Object.values(reads)
  const loading = items.length === 0 && queries.some((query) => query.isPending)
  const failed = queries.some(readFailed)
  /** Empty only when every read answered: a missing order to approve is not "nothing". */
  const empty = items.length === 0 && !loading && !failed
  return { items, loading, empty, missing: failed ? <MissingReads reads={reads} /> : null, dialogs }
}
