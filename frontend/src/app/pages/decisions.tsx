import { useMemo, useState } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { SearchIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ds/ui/input-group"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/ds/ui/sheet"
import { Skeleton } from "@/ds/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { NeedsYouList } from "@/ds/blocks/needs-you"
import { useOrders } from "@/lib/runtime/hooks"
import { orderBucket, orderFigures, STATUS_LABEL } from "@/lib/orders"
import { fmtDay, fmtPrice, fmtQty, fmtWhen, parseTs } from "@/lib/format"
import { useProposals } from "@/features/dossier/hooks"
import { useBridgeActions } from "@/features/bridge/hooks"
import { PageAlerts } from "@/app/shell/page-alerts"
import { useCrumbs } from "@/app/shell/page-meta"
import { useNeedsYou } from "@/app/data/needs-you"
import { MissingReads } from "@/app/data/not-loaded"
import { okData, readFailed } from "@/app/data/read"
import { actionTitle } from "@/app/assistant/describe"
import { instrumentPath } from "@/app/routes"

type HistoryRow = {
  id: string
  ts: number
  actor: string
  what: "Approved" | "Rejected" | "Postponed" | "Asked" | "Accepted" | "Confirmed" | "Dismissed"
  instrument: string | null
  reason: string
  outcome: { label: string; tone: Tone }
  detail: [string, string][]
}

const WHAT_TONE: Record<HistoryRow["what"], Tone> = { Approved: "outline", Accepted: "outline", Confirmed: "outline", Rejected: "muted", Dismissed: "muted", Postponed: "muted", Asked: "muted" }

/** Decisions — decide what waits for you and find every decision taken, with its outcome (DECISIONS §11). */
export function DecisionsPage() {
  useCrumbs([{ label: "Decisions" }])
  const [params, setParams] = useSearchParams()
  const needs = useNeedsYou()
  const orders = useOrders()
  const proposals = useProposals()
  const actions = useBridgeActions()
  const historyReads = { orders, proposals, "Assistant actions": actions }
  const historyQueries = Object.values(historyReads)
  const [q, setQ] = useState(params.get("instrument") ?? "")
  const [who, setWho] = useState<"all" | "user" | "agents">("all")
  const [open, setOpen] = useState<HistoryRow | null>(null)
  const pending = needs.items.filter((i) => i.group !== "alerts")
  const tab = params.get("tab") ?? (pending.length ? "needs" : "history")

  const history = useMemo<HistoryRow[]>(() => {
    const out: HistoryRow[] = []
    for (const o of orders.data ?? []) {
      if (!["approved", "rejected"].includes(o.approval_status)) continue
      const f = orderFigures(o)
      const done = orderBucket(o) === "done"
      out.push({
        id: `o${o.id}`,
        ts: parseTs(o.updated_ts ?? o.created_ts) ?? 0,
        actor: "luca",
        what: o.approval_status === "approved" ? "Approved" : "Rejected",
        instrument: o.ticker,
        reason: o.rejection_reason ?? `${o.side.toLowerCase() === "sell" ? "Sell" : "Buy"} ${fmtQty(f.qty)} ${o.ticker}`,
        outcome: o.approval_status === "rejected" ? { label: "Not sent", tone: "muted" } : o.status === "filled" ? { label: "Filled", tone: "success" } : done ? { label: STATUS_LABEL[o.status] ?? o.status, tone: "muted" } : { label: "Working", tone: "outline" },
        detail: [["Order", `#${o.id}`], ["Quantity", fmtQty(f.qty)], ["Entry", f.entry !== null ? `$${fmtPrice(f.entry)}` : "—"], ["Stop", f.stop !== null ? `$${fmtPrice(f.stop)}` : "—"], ["Target", f.tp !== null ? `$${fmtPrice(f.tp)}` : "—"], ["Status", STATUS_LABEL[o.status] ?? o.status]],
      })
    }
    for (const p of okData(proposals.data) ?? []) {
      if (p.status === "pending" || !p.decided_ts) continue
      const what = ({ accepted: "Accepted", rejected: "Rejected", deferred: "Postponed", asked: "Asked" } as const)[p.status as "accepted"] ?? "Accepted"
      out.push({
        id: `p${p.id}`,
        ts: parseTs(p.decided_ts) ?? 0,
        actor: p.decided_by ?? "portfolio_manager",
        what,
        instrument: p.ticker,
        reason: p.decision_reason ?? `${p.direction ?? "Proposal"} by ${resolveActor(p.agent).name}`,
        outcome: what === "Accepted" ? { label: "Sent to the risk gate", tone: "outline" } : { label: what, tone: "muted" },
        detail: [["Proposal", `#${p.id}`], ["Proposed by", resolveActor(p.agent).name], ["Proposed because", p.reason ?? "—"], ["Direction", p.direction ?? "—"], ["Conviction", p.conviction?.toFixed(2) ?? "—"], ["Size", p.sizing_fraction != null ? `${(p.sizing_fraction * 100).toFixed(1)}%` : "—"], ["R:R", p.risk_reward?.toFixed(1) ?? "—"]],
      })
    }
    for (const a of okData(actions.data) ?? []) {
      if (a.status === "pending" || !a.decided_ts) continue
      out.push({
        id: `a${a.id}`,
        ts: parseTs(a.decided_ts) ?? 0,
        actor: a.decided_by ?? "luca",
        what: a.status === "dismissed" ? "Dismissed" : "Confirmed",
        instrument: typeof a.payload.ticker === "string" ? a.payload.ticker.toUpperCase() : null,
        reason: actionTitle(a),
        outcome: a.status === "executed" ? { label: "Done", tone: "success" } : a.status === "failed" ? { label: "Failed", tone: "destructive" } : { label: a.status === "dismissed" ? "Not run" : "Running", tone: "muted" },
        detail: [["Assistant action", `#${a.id}`], ["Command", a.command], ...(a.result_reasons.length ? [["Result", a.result_reasons.join(" · ")] as [string, string]] : [])],
      })
    }
    return out.sort((x, y) => y.ts - x.ts)
  }, [orders.data, proposals.data, actions.data])

  const shown = history.filter((h) => (who === "all" || (who === "user" ? resolveActor(h.actor).kind === "human" : resolveActor(h.actor).kind !== "human")) && (!q || `${h.instrument ?? ""} ${h.reason}`.toLowerCase().includes(q.toLowerCase())))
  const byDay = shown.reduce<Record<string, HistoryRow[]>>((acc, h) => { const d = fmtDay(new Date(h.ts).toISOString()); (acc[d] ??= []).push(h); return acc }, {})
  const week = history.filter((h) => h.ts > Date.now() - 7 * 86_400_000)
  const approved = week.filter((h) => ["Approved", "Accepted", "Confirmed"].includes(h.what)).length
  const rejected = week.filter((h) => h.what === "Rejected").length
  const oldest = pending.at(-1)?.age

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <PageAlerts />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Decisions</h1>
          <p className="text-sm text-muted-foreground">{pending.length ? `${pending.length} waiting for you${oldest ? ` · oldest ${oldest}` : ""}` : needs.missing ? "Some items could not be loaded" : needs.loading ? "Loading…" : "Nothing waits for you"}</p>
        </div>
        <div className="flex gap-6 text-sm">
          <div className="flex flex-col"><span className="text-xs text-muted-foreground">Decisions this week</span><span className="text-xl font-semibold tabular-nums">{week.length}</span></div>
          <div className="flex flex-col"><span className="text-xs text-muted-foreground">Approved · rejected</span><span className="text-xl font-semibold tabular-nums">{approved} · {rejected}</span></div>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(v) => setParams((p) => { const n = new URLSearchParams(p); n.set("tab", String(v)); return n }, { replace: true })}>
        <TabsList><TabsTrigger value="needs">Needs you <span className="text-muted-foreground tabular-nums">{pending.length || (needs.missing ? "—" : 0)}</span></TabsTrigger><TabsTrigger value="history">History</TabsTrigger></TabsList>
        <TabsContent value="needs" className="mt-4">
          <NeedsYouList title="Needs you" description="Orders to approve, proposals waiting for the PM, Assistant actions to confirm. Alerts live in notifications." items={pending} loading={needs.loading} missing={needs.missing} tabs={["all", "approve", "pm", "confirm"]} />
        </TabsContent>
        <TabsContent value="history" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle>History</CardTitle>
              <CardDescription>Every decision, who took it, why, and what happened next</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <InputGroup className="max-w-xs"><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput value={q} placeholder="Instrument or reason" onChange={(e) => setQ(e.target.value)} /></InputGroup>
                <ToggleGroup value={[who]} onValueChange={(v) => v[0] && setWho(v[0] as typeof who)} variant="outline" size="sm"><ToggleGroupItem value="all">Everyone</ToggleGroupItem><ToggleGroupItem value="user">You</ToggleGroupItem><ToggleGroupItem value="agents">Agents</ToggleGroupItem></ToggleGroup>
              </div>
              <MissingReads reads={historyReads} />
              {shown.length === 0 && historyQueries.some((query) => query.isPending) ? <Skeleton className="h-40" /> : shown.length === 0 && historyQueries.some(readFailed) ? null : shown.length === 0 ? (
                <Empty className="py-10"><EmptyHeader><EmptyTitle>No decisions yet</EmptyTitle><EmptyDescription>Approvals, rejections and the PM's decisions appear here with their outcome. A full decision register needs the Runtime (not exposed yet): this history is rebuilt from orders, proposals and Assistant actions.</EmptyDescription></EmptyHeader></Empty>
              ) : Object.entries(byDay).map(([day, rows]) => (
                <div key={day} className="flex flex-col">
                  <span className="pb-1 text-xs font-medium text-muted-foreground">{day}</span>
                  {rows.map((h) => (
                    <button key={h.id} type="button" onClick={() => setOpen(h)} className="flex items-center gap-3 border-t py-3 text-left hover:bg-muted/50">
                      <AgentAvatar actor={h.actor} size="sm" />
                      <ToneBadge tone={WHAT_TONE[h.what]}>{h.what}</ToneBadge>
                      {h.instrument && <span className="text-sm font-medium">{h.instrument}</span>}
                      <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{h.reason}</span>
                      <ToneBadge tone={h.outcome.tone}>{h.outcome.label}</ToneBadge>
                      <span className="w-14 text-right text-xs text-muted-foreground tabular-nums">{fmtWhen(new Date(h.ts).toISOString())}</span>
                    </button>
                  ))}
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
      {needs.dialogs}

      <Sheet open={!!open} onOpenChange={(o) => !o && setOpen(null)}>
        <SheetContent className="w-full sm:max-w-md">
          {open && (
            <>
              <SheetHeader><SheetTitle>{open.what}{open.instrument ? ` · ${open.instrument}` : ""}</SheetTitle><SheetDescription>{resolveActor(open.actor).name} · {fmtWhen(new Date(open.ts).toISOString())}</SheetDescription></SheetHeader>
              <div className="flex flex-col gap-4 px-4">
                <p className="text-sm">{open.reason}</p>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">{open.detail.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className="tabular-nums">{v}</dd></div>)}</dl>
                <div className="flex items-center gap-2 text-sm"><span className="text-muted-foreground">Outcome</span><ToneBadge tone={open.outcome.tone}>{open.outcome.label}</ToneBadge></div>
                {open.instrument && <Button variant="outline" nativeButton={false} render={<Link to={instrumentPath(open.instrument)} />}>Open instrument</Button>}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
