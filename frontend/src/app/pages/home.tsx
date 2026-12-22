import { useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { InfoIcon } from "lucide-react"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Button } from "@/ds/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/ds/ui/hover-card"
import { Popover, PopoverContent, PopoverTrigger } from "@/ds/ui/popover"
import { Skeleton } from "@/ds/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { Delta } from "@/ds/identity/delta"
import { AnimatedNumber } from "@/ds/motion"
import { MiniCurve } from "@/ds/blocks/charts"
import { NeedsYouList } from "@/ds/blocks/needs-you"
import { LimitBar } from "@/ds/blocks/risk"
import { StatCard, money } from "@/ds/blocks/stat-card"
import { ActivityFeed } from "@/ds/blocks/agents"
import { useEquityHistory, usePortfolio } from "@/lib/runtime/hooks"
import { useSummary, usePositions, useAllocation } from "@/features/portfolio/hooks"
import { useOfficeAgents } from "@/features/office/hooks"
import { useBriefing } from "@/features/bridge/hooks"
import { fmtWhen, parseTs } from "@/lib/format"
import { PageAlerts } from "@/app/shell/page-alerts"
import { useNeedsYou } from "@/app/data/needs-you"
import { MissingReads, NotLoaded } from "@/app/data/not-loaded"
import { okData, readFailed, sourced } from "@/app/data/read"
import { PATH, agentPath } from "@/app/routes"

const DAY = 86_400_000
const SPAN: Record<string, number> = { "1D": DAY, "1W": 7 * DAY, "1M": 30 * DAY }
const SINCE: Record<string, string> = { "1D": "today", "1W": "this week", "1M": "this month" }

/** Home — how the fund is doing; what needs you is the next section (DECISIONS §9). */
export function HomePage() {
  const [period, setPeriod] = useState<"1D" | "1W" | "1M">("1D")
  const portfolio = usePortfolio()
  const history = useEquityHistory()
  const summary = useSummary()
  const positions = usePositions()
  const allocation = useAllocation()
  const agents = useOfficeAgents()
  const briefing = useBriefing()
  const needs = useNeedsYou()

  const s = sourced(summary.data)
  const value = s?.equity ?? portfolio.data?.equity ?? null
  const curve = useMemo(() => {
    const pts = (history.data ?? []).map((p) => ({ t: parseTs(p.ts) ?? 0, equity: p.equity }))
    const end = pts.at(-1)?.t ?? Date.now()
    const inSpan = pts.filter((p) => p.t >= end - SPAN[period])
    return (inSpan.length >= 2 ? inSpan : pts.slice(-2)).map((p) => ({ date: new Date(p.t).toLocaleString("en-US", { month: "short", day: "numeric", hour: period === "1D" ? "2-digit" : undefined, minute: period === "1D" ? "2-digit" : undefined }), equity: p.equity }))
  }, [history.data, period])
  const first = curve[0]?.equity
  const change = value !== null && first ? value - first : null
  const changePct = change !== null && first ? (change / first) * 100 : null

  const pos = sourced(positions.data) ?? []
  const openRisk = pos.reduce((a, p) => a + (p.open_risk_fraction ?? 0), 0) * 100
  const alloc = sourced(allocation.data)
  const cashW = alloc ? alloc.cash.weight * 100 : s && s.equity ? (s.cash / s.equity) * 100 : null
  const reserve = alloc?.cash.min_reserve != null ? alloc.cash.min_reserve * 100 : s?.cash_reserve_fraction != null ? s.cash_reserve_fraction * 100 : null

  const team = sourced(agents.data) ?? []
  const b = okData(briefing.data)
  const feed = (b?.items ?? []).slice(0, 5).map((it) => ({ id: it.id, actor: it.ticker ? `ticker:${it.ticker}` : "system", text: it.title, time: fmtWhen(it.ts), meta: it.detail ?? undefined }))
  const loading = summary.isPending && portfolio.isPending

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <PageAlerts />
      <MissingReads reads={{ "fund summary": summary, "cash reserve": allocation, agents }} />
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Popover>
              <PopoverTrigger render={<button type="button" className="flex items-center gap-1 text-sm text-muted-foreground" />}>Total value<InfoIcon className="size-3.5" /></PopoverTrigger>
              <PopoverContent align="start" className="w-72 text-sm">Positions at market value plus cash, in USD, across every instrument class.</PopoverContent>
            </Popover>
            {loading ? <Skeleton className="h-10 w-56" /> : value !== null ? <AnimatedNumber value={value} format={(v) => money(v)} className="text-4xl font-semibold tracking-tight tabular-nums" /> : <span className="text-4xl font-semibold text-muted-foreground">—</span>}
            <span className="flex items-center gap-2 text-sm">
              {change !== null ? <><Delta value={change} kind="amount" /><Delta value={changePct ?? 0} /></> : <span className="text-muted-foreground">—</span>}
              <span className="text-muted-foreground">{SINCE[period]}</span>
            </span>
          </div>
          <ToggleGroup value={[period]} onValueChange={(v) => v[0] && setPeriod(v[0] as typeof period)} variant="outline" size="sm">
            {(["1D", "1W", "1M"] as const).map((p) => <ToggleGroupItem key={p} value={p}>{p}</ToggleGroupItem>)}
          </ToggleGroup>
        </div>
        {history.isPending ? <Skeleton className="h-[120px]" /> : readFailed(history) ? <NotLoaded what="The value history" query={history} /> : <MiniCurve data={curve} height={120} />}
      </section>

      <section className="grid gap-4 md:grid-cols-3">
        {loading ? [0, 1, 2].map((i) => <Skeleton key={i} className="h-36" />) : (
          <>
            <StatCard label="Unrealized P&L" value={s ? money(s.unrealized_pnl) : "—"} delta={s && s.equity ? (s.unrealized_pnl / s.equity) * 100 : undefined} footer={s ? `${s.positions_count} open positions` : "Not available"} />
            <Card>
              <CardHeader><CardDescription>Cash vs reserve</CardDescription><CardTitle className="text-2xl font-semibold tabular-nums">{s ? money(s.cash) : "—"}</CardTitle></CardHeader>
              <CardContent>{cashW !== null && reserve !== null ? <LimitBar label="Cash" value={cashW} limit={reserve} kind="min" /> : <p className="text-sm text-muted-foreground">Reserve not available.</p>}</CardContent>
            </Card>
            <Card>
              <CardHeader><CardDescription>Open risk</CardDescription><CardTitle className="text-2xl font-semibold tabular-nums">{pos.length ? `${openRisk.toFixed(1)}%` : "—"}</CardTitle></CardHeader>
              <CardContent className="text-sm text-muted-foreground">{pos.length ? "Loss to every stop, as a share of the fund. A limit for it is not exposed yet." : positions.isPending ? "Loading…" : readFailed(positions) ? "The positions could not be loaded." : "No open positions."}</CardContent>
            </Card>
          </>
        )}
      </section>

      <NeedsYouList items={needs.items} loading={needs.loading} missing={needs.missing} limit={5} viewAll={<Link to={PATH.decisions} />} description={needs.items.length ? `${needs.items.length} item${needs.items.length === 1 ? "" : "s"} · most urgent first` : needs.empty ? "Nothing waits for you" : undefined} />
      {needs.dialogs}

      <Card>
        <CardHeader>
          <CardTitle>Activity</CardTitle>
          <CardDescription>What the fund did lately</CardDescription>
          <CardAction className="flex items-center gap-1">
            {team.slice(0, 8).map((a) => (
              <HoverCard key={a.name}>
                <HoverCardTrigger render={<Link to={agentPath(a.name)} />}><AgentAvatar actor={a.name} size="sm" status={a.status ?? undefined} /></HoverCardTrigger>
                <HoverCardContent className="w-64 text-sm"><span className="font-medium">{resolveActor(a.name).name}</span><p className="text-muted-foreground">{a.current?.label ?? (a.status === "working" ? "Working" : "Idle")}</p></HoverCardContent>
              </HoverCard>
            ))}
            <Button variant="ghost" size="sm" nativeButton={false} render={<Link to={PATH.agents} />}>Agents</Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          {briefing.isPending ? <Skeleton className="h-32" /> : readFailed(briefing) ? <NotLoaded what="The activity" query={briefing} /> : feed.length ? <ActivityFeed entries={feed} /> : <Empty className="py-6"><EmptyHeader><EmptyTitle>No activity yet</EmptyTitle><EmptyDescription>Trades, decisions and analyses appear here as they happen.</EmptyDescription></EmptyHeader></Empty>}
        </CardContent>
      </Card>
    </div>
  )
}
