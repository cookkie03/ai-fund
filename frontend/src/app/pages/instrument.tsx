import { useMemo, useState } from "react"
import { Link, useParams } from "react-router-dom"
import { BellIcon, ClockIcon, MessageSquareIcon, NewspaperIcon } from "lucide-react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/ds/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ds/ui/dialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Field, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/ds/ui/item"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { Textarea } from "@/ds/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ds/ui/tooltip"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { Delta } from "@/ds/identity/delta"
import { ToneBadge } from "@/ds/identity/status-badge"
import { DecideDialog } from "@/ds/blocks/proposals"
import { Mosaic } from "@/ds/blocks/mosaic"
import { Timeline, type TimelineEvent } from "@/ds/blocks/timeline"
import { money } from "@/ds/blocks/stat-card"
import { useDossier, useDossierHistory, useProposals } from "@/features/dossier/hooks"
import { usePositions } from "@/features/portfolio/hooks"
import { useTimeline } from "@/features/timeline/hooks"
import { timelineView } from "@/app/timeline/events"
import { useAnnotations, useBars, useCommand, useCycles, useOrders, useWatchlist } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { useBridge } from "@/features/bridge/state"
import { orderFigures, STATUS_LABEL } from "@/lib/orders"
import { fmtDay, fmtPrice, fmtQty, fmtWhen, parseTs } from "@/lib/format"
import { PageAlerts } from "@/app/shell/page-alerts"
import { useCrumbs } from "@/app/shell/page-meta"
import { MissingReads, NotLoaded } from "@/app/data/not-loaded"
import { okData, readFailed, sourced } from "@/app/data/read"
import { ExitsFlow, OrderFlow, SellFlow, useCapitalOff } from "@/app/data/capital"
import { toDsProposal } from "@/app/data/needs-you"
import { MarketChart, useHiddenAuthors, type ChartLevel } from "@/app/chart/market-chart"
import { AnalysisMapCard } from "@/app/analysis/analysis-map"
import { useUi } from "@/app/ui-state"
import { PATH } from "@/app/routes"

const SPECIALISTS = ["technical_analyst", "fundamental_analyst", "sentiment_analyst", "market_analyst", "risk_analyst"]
const pct = (f: number | null | undefined, d = 1) => (f === null || f === undefined ? "—" : `${(f * 100).toFixed(d)}%`)

/** Instrument — everything we know and decide about one instrument, updated in real time (DECISIONS §12). */
export function InstrumentPage() {
  const symbol = (useParams().symbol ?? "").toUpperCase()
  useCrumbs([{ label: "Portfolio", to: PATH.portfolio }, { label: symbol }])
  const { connection } = useRuntime()
  const ui = useUi()
  const bridge = useBridge()
  const dossierQ = useDossier(symbol)
  const historyQ = useDossierHistory(symbol)
  const positions = usePositions()
  const proposals = useProposals({ ticker: symbol, status: "pending" })
  const cycles = useCycles(symbol)
  const orders = useOrders()
  const watchlist = useWatchlist()
  const timelineQ = useTimeline({ ticker: symbol })
  const bars = useBars(symbol, "1d", 5)
  const drawings = useAnnotations(symbol)
  const [tab, setTab] = useState("overview")
  const [sell, setSell] = useState(false)
  const [exits, setExits] = useState(false)
  const [order, setOrder] = useState(false)
  const [deciding, setDeciding] = useState(false)
  const [reminder, setReminder] = useState(false)
  const [levels, setLevels] = useState<ChartLevel[]>([])
  const [hidden, toggleHidden] = useHiddenAuthors()
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null)
  const capitalOff = useCapitalOff()

  const reads = { "investment state": dossierQ, "its versions": historyQ, position: positions, proposals, analyses: cycles, orders, "tasks and alerts": timelineQ, drawings }
  const d = okData(dossierQ.data)
  const pos = (sourced(positions.data) ?? []).find((p) => p.ticker === symbol) ?? null
  // Say only what was read: an unread position is not "not in portfolio", and the watchlist is checked.
  const onWatchlist = watchlist.data?.some((w) => w.ticker === symbol)
  const notHeld = positions.isPending ? "Loading…" : !sourced(positions.data) ? "Position not available" : onWatchlist ? "Not in portfolio · on the watchlist" : "Not in portfolio"
  const proposal = (okData(proposals.data) ?? [])[0] ?? null
  const running = (cycles.data ?? []).find((c) => !c.closed_ts) ?? null
  const b = bars.data ?? []
  const last = b.at(-1)?.close ?? d?.identity.current_price ?? pos?.current_price ?? null
  const prev = b.length > 1 ? b[b.length - 2].close : null
  const dayPct = last !== null && prev ? ((last - prev) / prev) * 100 : null
  const ask = (text: string) => { bridge.seedComposer(text); ui.setAssistantOpen(true) }
  const desks = d?.desks ?? []
  const byAgent = (a: string) => desks.filter((f) => f.agent === a && f.status !== "superseded")

  const stored = useMemo(() => {
    const read = sourced(timelineQ.data)
    return read ? timelineView(read, Date.now()) : null
  }, [timelineQ.data])
  const timeline = useMemo<TimelineEvent[]>(() => {
    const out: TimelineEvent[] = []
    for (const x of d?.decisions ?? []) out.push({ id: `d${x.ts}${x.actor}`, ts: parseTs(x.ts) ?? 0, kind: "decision", title: `${resolveActor(x.actor).name} · ${x.action}`, detail: x.reason ?? undefined, actor: x.actor })
    for (const x of d?.lessons ?? []) out.push({ id: `l${x.ts}`, ts: parseTs(x.ts) ?? 0, kind: "lesson", title: "Lesson", detail: x.text })
    for (const v of historyQ.data && okData(historyQ.data) ? okData(historyQ.data)! : []) out.push({ id: `v${v.version}`, ts: parseTs(v.ts) ?? 0, kind: "version", title: `Investment state v${v.version}`, detail: v.sections_changed.length ? `Changed: ${v.sections_changed.join(", ")}` : undefined, actor: v.author })
    for (const c of cycles.data ?? []) out.push({ id: `c${c.id}`, ts: parseTs(c.opened_ts) ?? 0, kind: "analysis", title: `Analysis #${c.id}`, detail: c.outcome ?? (c.closed_ts ? "Closed" : "Running"), status: c.closed_ts ? undefined : { label: "Running", tone: "success" } })
    for (const o of (orders.data ?? []).filter((o) => o.ticker === symbol)) {
      const f = orderFigures(o)
      out.push({ id: `o${o.id}`, ts: parseTs(o.created_ts) ?? 0, kind: "order", highlight: true, title: `${o.side.toLowerCase() === "sell" ? "Sell" : "Buy"} ${fmtQty(f.qty)} @ ${f.entry !== null ? `$${fmtPrice(f.entry)}` : "market"}`, detail: `Order #${o.id}`, status: { label: STATUS_LABEL[o.status] ?? o.status, tone: o.status === "filled" ? "success" : "outline" } })
    }
    // Orders, analyses and decisions come from their own reads above; the timeline adds the queue, the alerts and the calendar.
    out.push(...(stored?.events ?? []).filter((e) => e.kind === "task" || e.kind === "alert" || e.kind === "market" || e.kind === "lesson"))
    for (const c of d?.thesis?.catalysts ?? []) if (c.date) out.push({ id: `cat${c.text}`, ts: parseTs(c.date) ?? 0, kind: "market", title: c.text })
    return out
  }, [d, historyQ.data, cycles.data, orders.data, stored, symbol])

  const tiles = [
    ...(running ? [{ id: "run", span: 2 as const, node: (
      <Card size="sm"><CardHeader><CardTitle className="flex items-center gap-2"><span className="size-1.5 rounded-full bg-success ds-breathe" />Running now</CardTitle><CardDescription>One analysis at a time · alerts that fire meanwhile reach it as messages</CardDescription></CardHeader>
        <CardContent className="text-sm">Analysis #{running.id} · since {fmtWhen(running.opened_ts)}{running.messages.length ? ` · ${running.messages.length} messages` : ""}</CardContent></Card>) }] : []),
    { id: "state", node: (
      <Card size="sm"><CardHeader><CardTitle>Investment state</CardTitle><CardDescription>{d ? `v${d.version}${d.updated_ts ? ` · ${fmtWhen(d.updated_ts)}` : ""}${d.updated_by ? ` · ${resolveActor(d.updated_by).name}` : ""}${d.stale_count ? ` · ${d.stale_count} stale` : ""}` : "No investment state yet"}</CardDescription></CardHeader>
        <CardContent>{d?.thesis ? <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4"><div><dt className="text-xs text-muted-foreground">Direction</dt><dd className="font-medium capitalize">{d.thesis.direction}</dd></div><div><dt className="text-xs text-muted-foreground">Conviction</dt><dd className="font-medium tabular-nums">{d.thesis.conviction?.toFixed(2) ?? "—"}</dd></div><div><dt className="text-xs text-muted-foreground">Horizon</dt><dd className="font-medium">{d.thesis.time_horizon ?? "—"}</dd></div><div><dt className="text-xs text-muted-foreground">Next check</dt><dd className="font-medium">{fmtDay(d.thesis.next_check_date)}</dd></div></dl> : <p className="text-sm text-muted-foreground">The agents write it at their first analysis.</p>}</CardContent></Card>) },
    ...(pos ? [{ id: "perf", node: (
      <Card size="sm"><CardHeader><CardTitle>Performance</CardTitle><CardDescription>{pos.opened_ts ? `Since entry ${fmtDay(pos.opened_ts)}${pos.days_held != null ? ` · ${pos.days_held} days` : ""}` : "Open position"}</CardDescription></CardHeader>
        <CardContent className="grid grid-cols-3 gap-3 text-sm"><div><span className="text-xs text-muted-foreground">Since entry</span><div>{pos.unrealized_pnl_fraction != null ? <Delta value={pos.unrealized_pnl_fraction * 100} /> : "—"}</div></div><div><span className="text-xs text-muted-foreground">Today</span><div>{dayPct !== null ? <Delta value={dayPct} /> : "—"}</div></div><div><span className="text-xs text-muted-foreground">P&L</span><div>{pos.unrealized_pnl != null ? <Delta value={pos.unrealized_pnl} kind="amount" /> : "—"}</div></div></CardContent></Card>) }] : []),
    ...(d?.thesis ? [{ id: "thesis", node: (
      <Card size="sm"><CardHeader><CardTitle>Thesis</CardTitle><CardDescription>Why we {pos ? "hold" : "watch"} it</CardDescription></CardHeader>
        <CardContent className="flex flex-col gap-1.5 text-sm">{d.thesis.pro.map((x) => <span key={x}><span className="text-success">+</span> {x}</span>)}{d.thesis.contro.map((x) => <span key={x}><span className="text-destructive">−</span> {x}</span>)}</CardContent></Card>) }] : []),
    ...(d?.proposal || proposal ? [{ id: "prop", node: (
      <Card size="sm"><CardHeader><CardTitle>Proposal & risk gate</CardTitle><CardDescription>{proposal ? `${proposal.direction ?? "Proposal"}${proposal.sizing_fraction != null ? ` ${pct(proposal.sizing_fraction)}` : ""} · ${proposal.status}` : d?.proposal?.status}</CardDescription>{d?.risk && <CardAction><ToneBadge tone={d.risk.guardrails.every((g) => g.ok) ? "success" : "destructive"}>{d.risk.verdict}</ToneBadge></CardAction>}</CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          {d?.proposal && <dl className="grid grid-cols-4 gap-2 tabular-nums"><div><dt className="text-xs text-muted-foreground">Entry</dt><dd>{d.proposal.entry_price != null ? `$${fmtPrice(d.proposal.entry_price)}` : "—"}</dd></div><div><dt className="text-xs text-muted-foreground">Stop</dt><dd>{d.proposal.stop_price != null ? `$${fmtPrice(d.proposal.stop_price)}` : "—"}</dd></div><div><dt className="text-xs text-muted-foreground">Target</dt><dd>{d.proposal.target_price != null ? `$${fmtPrice(d.proposal.target_price)}` : "—"}</dd></div><div><dt className="text-xs text-muted-foreground">R:R</dt><dd>{d.proposal.risk_reward?.toFixed(2) ?? "—"}</dd></div></dl>}
          {d?.risk && <div className="flex flex-wrap gap-1">{d.risk.guardrails.map((g) => <ToneBadge key={g.rule} tone={g.ok ? "outline" : "destructive"}>{g.rule}{g.detail ? ` ${g.detail}` : ""}</ToneBadge>)}</div>}
        </CardContent></Card>) }] : []),
    { id: "spec", node: (
      <Card size="sm"><CardHeader><CardTitle>Specialists</CardTitle><CardDescription>Each analyst's latest view · full text in Analysis</CardDescription></CardHeader>
        <CardContent className="flex flex-col gap-2.5">{SPECIALISTS.map((a) => { const f = byAgent(a)[0]; return <div key={a} className="flex items-start gap-2 text-sm"><AgentAvatar actor={a} size="sm" /><span className="min-w-0 flex-1"><span className="font-medium">{resolveActor(a).name}</span><span className="block truncate text-muted-foreground">{f ? f.text : "No section yet"}</span></span>{f?.status === "stale" && <ToneBadge tone="warning">Stale</ToneBadge>}</div> })}</CardContent></Card>) },
    { id: "next", node: (
      <Card size="sm"><CardHeader><CardTitle>Next up</CardTitle><CardDescription>Scheduled checks and market events</CardDescription></CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">{timeline.filter((e) => e.planned ?? e.ts > Date.now()).sort((x, y) => x.ts - y.ts).slice(0, 4).map((e) => <span key={e.id} className="flex gap-2"><span className="w-16 text-muted-foreground tabular-nums">{fmtDay(new Date(e.ts).toISOString())}</span>{e.title}</span>)}{!timeline.some((e) => e.planned ?? e.ts > Date.now()) && <span className="text-muted-foreground">{timelineQ.isPending ? "Loading…" : readFailed(timelineQ) ? "The schedule could not be loaded." : "Nothing scheduled."}</span>}<Button variant="ghost" size="xs" className="self-start" onClick={() => setTab("timeline")}>Full timeline</Button></CardContent></Card>) },
    { id: "fit", node: (
      <Card size="sm"><CardHeader><CardTitle>Portfolio fit</CardTitle><CardDescription>How it sits in the fund</CardDescription></CardHeader>
        <CardContent className="grid grid-cols-3 gap-3 text-sm"><div><span className="text-xs text-muted-foreground">Weight</span><div className="font-medium tabular-nums">{pct(pos?.weight ?? d?.portfolio.position_weight)}</div></div><div><span className="text-xs text-muted-foreground">Sector</span><div className="font-medium">{pos?.sector ?? d?.identity.sector ?? "—"}</div></div><div><span className="text-xs text-muted-foreground">Sector exposure</span><div className="font-medium tabular-nums">{pct(d?.portfolio.sector_exposure)}</div></div></CardContent></Card>) },
    { id: "facts", node: (
      <Card size="sm"><CardHeader><CardTitle>Key facts</CardTitle></CardHeader>
        <CardContent><dl className="grid grid-cols-2 gap-2 text-sm">{([["Sector", d?.identity.sector], ["Industry", d?.identity.industry], ["Market cap", d?.identity.market_cap != null ? `$${(d.identity.market_cap / 1e9).toFixed(0)}B` : null], ["Currency", d?.identity.currency]] as [string, string | null | undefined][]).filter(([, v]) => v).map(([k, v]) => <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd>{v}</dd></div>)}</dl></CardContent></Card>) },
  ]

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <PageAlerts />
      <MissingReads reads={reads} />
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{symbol}</h1>
        <span className="text-sm text-muted-foreground">{d?.identity.name ?? ""}</span>
        <Badge variant="outline">Equity</Badge>
        <span className="text-2xl font-semibold tabular-nums">{last !== null ? `$${fmtPrice(last)}` : "—"}</span>
        {dayPct !== null && <Delta value={dayPct} />}
      </div>

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <Tabs value={tab} onValueChange={(v) => setTab(String(v))}>
            <TabsList><TabsTrigger value="overview">Overview</TabsTrigger><TabsTrigger value="analysis">Analysis</TabsTrigger><TabsTrigger value="chart">Chart</TabsTrigger><TabsTrigger value="timeline">Timeline</TabsTrigger></TabsList>
            <TabsContent value="overview" className="mt-4">
              {dossierQ.isPending ? <div className="grid gap-4 md:grid-cols-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-36" />)}</div> : readFailed(dossierQ) ? <NotLoaded what="The investment state" query={dossierQ} className="border py-8" /> : <Mosaic tiles={tiles} storageKey="aifund.instrument.overview" />}
            </TabsContent>
            <TabsContent value="analysis" className="mt-4 flex flex-col gap-4">{readFailed(dossierQ) ? <NotLoaded what="The investment state" query={dossierQ} className="border py-8" /> : <Analysis symbol={symbol} desks={desks} thesis={d?.thesis ?? null} notes={d?.notes ?? []} />}<AnalysisMapCard symbol={symbol} /></TabsContent>
            <TabsContent value="chart" className="mt-4 flex flex-col gap-4">
              <MarketChart symbol={symbol} height={460} hiddenAuthors={hidden} focus={focus} onLevels={(l) => setLevels(l)} />
              <Card>
                <CardHeader><CardTitle>Levels</CardTitle><CardDescription>Every level drawn on the chart, by author</CardDescription></CardHeader>
                <CardContent className="px-0">
                  {levels.length === 0 ? <p className="px-6 text-sm text-muted-foreground">{readFailed(drawings) ? "The levels could not be loaded." : "No levels drawn yet."}</p> : (
                    <Table>
                      <TableHeader><TableRow><TableHead className="pl-6">Level</TableHead><TableHead className="text-right">Price</TableHead><TableHead className="text-right">From price</TableHead><TableHead>Author</TableHead><TableHead>When</TableHead><TableHead className="pr-6" /></TableRow></TableHeader>
                      <TableBody>{levels.map((l) => (
                        <TableRow key={l.id} className={hidden.includes(l.author) ? "opacity-50" : ""}>
                          <TableCell className="pl-6 font-medium">{l.label}</TableCell>
                          <TableCell className="text-right tabular-nums">{l.price != null ? `$${fmtPrice(l.price)}` : "—"}</TableCell>
                          <TableCell className="text-right">{l.price != null && last ? <Delta value={((l.price - last) / last) * 100} /> : "—"}</TableCell>
                          <TableCell><AgentAvatar actor={l.author} size="sm" showName /></TableCell>
                          <TableCell className="text-muted-foreground">{fmtWhen(l.updated)}</TableCell>
                          <TableCell className="pr-6 text-right"><Button variant="ghost" size="xs" onClick={() => setFocus({ id: l.id, nonce: Date.now() })}>Focus</Button><Button variant="ghost" size="xs" onClick={() => toggleHidden(l.author)}>{hidden.includes(l.author) ? "Show author" : "Hide author"}</Button></TableCell>
                        </TableRow>
                      ))}</TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
            <TabsContent value="timeline" className="mt-4"><Card><CardContent><Timeline events={timeline} rules={stored?.rules} /></CardContent></Card></TabsContent>
          </Tabs>
        </div>

        <aside className="flex w-full shrink-0 flex-col gap-4 lg:sticky lg:top-0 lg:w-80">
          <Card size="sm">
            <CardHeader><CardTitle>Position</CardTitle><CardDescription>{pos ? `${fmtQty(pos.qty)} shares · ${pct(pos.weight)} of value` : notHeld}</CardDescription></CardHeader>
            {pos && <CardContent><dl className="grid grid-cols-2 gap-3 text-sm tabular-nums"><div><dt className="text-xs text-muted-foreground">Value</dt><dd className="font-medium">{pos.market_value != null ? money(pos.market_value) : "—"}</dd></div><div><dt className="text-xs text-muted-foreground">P&L</dt><dd>{pos.unrealized_pnl != null ? <Delta value={pos.unrealized_pnl} kind="amount" /> : "—"}</dd></div><div><dt className="text-xs text-muted-foreground">Stop</dt><dd className="font-medium">{pos.stop_price != null ? `$${fmtPrice(pos.stop_price)}` : "—"}</dd></div><div><dt className="text-xs text-muted-foreground">Target</dt><dd className="font-medium">{pos.target_price != null ? `$${fmtPrice(pos.target_price)}` : "—"}</dd></div></dl></CardContent>}
            <CardFooter className="grid grid-cols-3 gap-2">
              <Button variant="outline" size="sm" onClick={() => setOrder(true)}>New order</Button>
              <Button variant="outline" size="sm" disabled={!pos} onClick={() => setExits(true)}>Modify exits</Button>
              <Button variant="destructive" size="sm" disabled={!pos} onClick={() => setSell(true)}>Sell</Button>
            </CardFooter>
          </Card>
          {proposal && (
            <Card size="sm">
              <CardHeader><CardTitle>Proposal</CardTitle><CardDescription>{proposal.direction ?? "Proposal"}{proposal.sizing_fraction != null ? ` ${pct(proposal.sizing_fraction)}` : ""} · waiting for the PM</CardDescription></CardHeader>
              <CardFooter className="grid grid-cols-2 gap-2"><Button variant="ghost" size="sm" onClick={() => ask(`About the ${symbol} proposal #${proposal.id}: `)}>Ask</Button><Button variant="outline" size="sm" disabled={!!capitalOff && !connection.reachable} onClick={() => setDeciding(true)}>Decide for PM</Button></CardFooter>
            </Card>
          )}
          <Card size="sm" className="py-2">
            <CardContent className="flex flex-col px-2">
              <Tooltip><TooltipTrigger render={<span />}><Item size="sm" className="opacity-60"><BellIcon className="size-4" /><ItemContent><ItemTitle>Manage alerts</ItemTitle></ItemContent></Item></TooltipTrigger><TooltipContent>Alert rules need the Runtime (not exposed yet)</TooltipContent></Tooltip>
              <Item size="sm" render={<button type="button" onClick={() => setReminder(true)} disabled={!connection.reachable} />} className="text-left hover:bg-muted"><ClockIcon className="size-4" /><ItemContent><ItemTitle>Add reminder</ItemTitle></ItemContent></Item>
              <Item size="sm" render={<button type="button" onClick={() => ask(`@ticker:${symbol} `)} />} className="text-left hover:bg-muted"><MessageSquareIcon className="size-4" /><ItemContent><ItemTitle>Agent chat</ItemTitle><ItemDescription>Writes to the {symbol} agent through the Assistant</ItemDescription></ItemContent></Item>
            </CardContent>
          </Card>
          <Item variant="outline" render={<Link to={`${PATH.news}?ticker=${symbol}`} />}><NewspaperIcon className="size-4" /><ItemContent><ItemTitle>News for {symbol}</ItemTitle><ItemDescription>Opens News filtered on {symbol}</ItemDescription></ItemContent><ItemActions /></Item>
        </aside>
      </div>

      <SellFlow position={pos ? { symbol, qty: pos.qty, price: pos.current_price, stop: pos.stop_price, target: pos.target_price } : null} open={sell} onOpenChange={setSell} />
      <ExitsFlow position={pos ? { symbol, qty: pos.qty, price: pos.current_price, stop: pos.stop_price, target: pos.target_price } : null} open={exits} onOpenChange={setExits} />
      <OrderFlow symbol={symbol} price={last} bracket={d?.proposal ? { stop: d.proposal.stop_price, target: d.proposal.target_price } : undefined} open={order} onOpenChange={setOrder} />
      {proposal && <DecideProposal open={deciding} onOpenChange={setDeciding} proposal={proposal} />}
      <ReminderDialog open={reminder} onOpenChange={setReminder} symbol={symbol} />
    </div>
  )
}

function DecideProposal({ open, onOpenChange, proposal }: { open: boolean; onOpenChange: (o: boolean) => void; proposal: Parameters<typeof toDsProposal>[0] }) {
  const { health } = useRuntime()
  const decide = useCommand("decide_proposal", { success: "Decision sent to the Portfolio Manager", invalidate: [["proposals"], ["dossier"]] })
  return (
    <DecideDialog p={toDsProposal(proposal)} open={open} onOpenChange={onOpenChange} halted={!!health?.halted}
      onSubmit={({ action, reason, size, until }) => {
        const map = { accept: "accept", postpone: "defer", reject: "reject", ask: "ask" } as const
        const frac = size ? Number(String(size).replace(/[^0-9.]/g, "")) / 100 : NaN
        decide.mutate({ proposal_id: proposal.id, action: map[action], reason, confirm: true, ...(action === "accept" && Number.isFinite(frac) && frac > 0 ? { sizing_fraction: frac } : {}), ...(action === "postpone" && until ? { next_check_date: until.toISOString().slice(0, 10) } : {}) }, { onSuccess: () => onOpenChange(false) })
      }} />
  )
}

function ReminderDialog({ open, onOpenChange, symbol }: { open: boolean; onOpenChange: (o: boolean) => void; symbol: string }) {
  const [reason, setReason] = useState("")
  const [when, setWhen] = useState("")
  const enqueue = useCommand("enqueue_task", { success: "Reminder added to the agent's queue", invalidate: [["cycles"]] })
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Add a reminder for the {symbol} agent</DialogTitle><DialogDescription>It joins the agent's queue: one task runs at a time.</DialogDescription></DialogHeader>
        <Field><FieldLabel>What it should look at</FieldLabel><Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Re-check the levels after the CPI print" /></Field>
        <Field><FieldLabel>When</FieldLabel><Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
        <DialogFooter><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={reason.trim().length < 5 || enqueue.isPending} onClick={() => enqueue.mutate({ agent: `ticker:${symbol}`, ticker: symbol, reason: reason.trim(), ...(when ? { when_ts: new Date(when).toISOString() } : {}) }, { onSuccess: () => { setReason(""); setWhen(""); onOpenChange(false) } })}>Add to queue</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Analysis({ symbol, desks, thesis, notes }: { symbol: string; desks: { agent: string; section: string; text: string; ts: string; status: string }[]; thesis: { direction: string; conviction: number | null; pro: string[]; contro: string[]; author: string; ts: string } | null; notes: { id: number | string; author: string; text: string; ts: string }[] }) {
  const [who, setWho] = useState("synthesis")
  const [note, setNote] = useState("")
  const add = useCommand("add_dossier_note", { success: "Note added: the agents read it at the next analysis", invalidate: [["dossier"]] })
  const agents = ["synthesis", ...SPECIALISTS, "you"]
  const label = (a: string) => (a === "synthesis" ? "Synthesis" : a === "you" ? "Your notes" : resolveActor(a).name.replace(" Analyst", "").replace(" Manager", ""))
  const facts = desks.filter((f) => f.agent === who)
  return (
    <div className="flex flex-col gap-4">
      <ToggleGroup value={[who]} onValueChange={(v) => v[0] && setWho(v[0])} variant="outline" size="sm" className="flex-wrap">{agents.map((a) => <ToggleGroupItem key={a} value={a}>{label(a)}</ToggleGroupItem>)}</ToggleGroup>
      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2">{who !== "synthesis" && who !== "you" && <AgentAvatar actor={who} size="sm" />}{who === "synthesis" ? "Portfolio Manager · synthesis" : label(who)}</CardTitle>
          <CardDescription>{who === "synthesis" ? (thesis ? `${fmtWhen(thesis.ts)} · reads every section` : "No synthesis yet") : who === "you" ? "Your section of the investment state · the agents read it" : facts[0] ? fmtWhen(facts[0].ts) : "No section yet"}</CardDescription></CardHeader>
        <CardContent className="flex max-w-[72ch] flex-col gap-3 text-sm leading-relaxed">
          {who === "synthesis" && thesis && <><p><span className="font-medium capitalize">{thesis.direction}</span> · conviction {thesis.conviction?.toFixed(2) ?? "—"}</p>{thesis.pro.map((x) => <p key={x}>+ {x}</p>)}{thesis.contro.map((x) => <p key={x}>− {x}</p>)}</>}
          {who !== "synthesis" && who !== "you" && (facts.length ? facts.map((f, i) => <div key={i} className="flex flex-col gap-1"><span className="text-xs text-muted-foreground">{f.section}{f.status === "stale" ? " · stale" : ""}</span><p className="whitespace-pre-wrap">{f.text}</p></div>) : <Empty className="py-6"><EmptyHeader><EmptyTitle>No section yet</EmptyTitle><EmptyDescription>{label(who)} writes it at the next analysis of {symbol}.</EmptyDescription></EmptyHeader></Empty>)}
          {who === "you" && <>{notes.map((n) => <p key={n.id}>{n.text} <span className="text-xs text-muted-foreground">{fmtDay(n.ts)}</span></p>)}{!notes.length && <p className="text-muted-foreground">No notes yet.</p>}</>}
        </CardContent>
        {who === "you" && <CardFooter className="gap-2"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note for the agents…" /><Button disabled={note.trim().length < 3 || add.isPending} onClick={() => add.mutate({ ticker: symbol, text: note.trim() }, { onSuccess: () => setNote("") })}>Add</Button></CardFooter>}
      </Card>
    </div>
  )
}
