import { useMemo, useState } from "react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import { MoreHorizontalIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/ds/ui/card"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ds/ui/dropdown-menu"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ds/ui/dialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Field, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { Textarea } from "@/ds/ui/textarea"
import { Toggle } from "@/ds/ui/toggle"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { Delta } from "@/ds/identity/delta"
import { AgentAvatar } from "@/ds/identity/agent-avatar"
import { AnimatedNumber } from "@/ds/motion"
import { EquityChart } from "@/ds/blocks/charts"
import { LimitBar } from "@/ds/blocks/risk"
import { money } from "@/ds/blocks/stat-card"
import { useAllocation, useAttribution, useBenchmark, useBrokerOrders, useEquityCurve, usePerformance, usePortfolioTrades, usePositions, useRiskHistory, useRiskLimits, useSummary, useUpdateRiskLimits } from "@/features/portfolio/hooks"
import { LIMIT_NAMES, PERIODS, PERIOD_LABEL, type LimitName, type Period, type PortfolioPosition, type BrokerOrder } from "@/features/portfolio/types"
import { fmtDay, fmtWhen, parseTs } from "@/lib/format"
import { PageAlerts } from "@/app/shell/page-alerts"
import { useCrumbs } from "@/app/shell/page-meta"
import { TradeReviewsSheet } from "@/app/portfolio/trade-reviews"
import { MissingReads, NotLoaded } from "@/app/data/not-loaded"
import { readFailed, sourced } from "@/app/data/read"
import { ExitsFlow, SellFlow, useCapitalOff, type PositionRef } from "@/app/data/capital"
import { instrumentPath, PATH } from "@/app/routes"

const pct = (f: number | null | undefined, d = 1) => (f === null || f === undefined ? "—" : `${(f * 100).toFixed(d)}%`)
const DAY = 86_400_000
const SPAN: Record<Period, number> = { "1D": DAY, "1W": 7 * DAY, "1M": 30 * DAY, "3M": 91 * DAY, "6M": 182 * DAY, YTD: 0, "1Y": 365 * DAY, "5Y": 1826 * DAY, ALL: Infinity }
const SINCE: Record<Period, string> = { "1D": "today", "1W": "this week", "1M": "this month", "3M": "in 3 months", "6M": "in 6 months", YTD: "this year", "1Y": "in a year", "5Y": "in 5 years", ALL: "since inception" }

const LIMIT_LABEL: Record<LimitName, string> = {
  max_risk_per_trade_fraction: "Risk per trade",
  max_position_fraction: "Position size",
  max_sector_fraction: "Sector exposure",
  max_open_positions: "Open positions",
  min_cash_reserve_fraction: "Cash reserve",
  min_risk_reward_ratio: "Minimum risk : reward",
  earnings_embargo_days: "Earnings embargo (days)",
}
const isFraction = (n: string) => n.endsWith("_fraction")

function orderPrice(o: BrokerOrder): string {
  if (o.avg_fill_price != null) return `$${o.avg_fill_price.toFixed(2)}`
  if (o.limit_price != null) return `limit $${o.limit_price.toFixed(2)}`
  if (o.stop_price != null) return `stop $${o.stop_price.toFixed(2)}`
  return "market"
}

function toRef(p: PortfolioPosition): PositionRef {
  return { symbol: p.ticker, qty: p.qty, price: p.current_price, stop: p.stop_price, target: p.target_price }
}

/** Portfolio — what we own and how it performs (DECISIONS §10). */
export function PortfolioPage() {
  useCrumbs([{ label: "Portfolio" }])
  const navigate = useNavigate()
  const [period, setPeriod] = useState<Period>("1M")
  const [spy, setSpy] = useState(false)
  const [params, setParams] = useSearchParams()
  const tab = ["positions", "activity", "performance", "risk"].includes(params.get("tab") ?? "") ? params.get("tab")! : "positions"
  const setTab = (t: string) => setParams((p) => { const n = new URLSearchParams(p); if (t === "positions") n.delete("tab"); else n.set("tab", t); return n }, { replace: true })
  const [sell, setSell] = useState<PositionRef | null>(null)
  const [exits, setExits] = useState<PositionRef | null>(null)
  const [reviewing, setReviewing] = useState<{ id: number; ticker: string } | null>(null)
  const [closedShown, setClosedShown] = useState(12)
  const summary = useSummary()
  const positions = usePositions()
  const brokerOrders = useBrokerOrders()
  const allocation = useAllocation()
  const equity = useEquityCurve()
  const benchmark = useBenchmark(spy)
  const perf = usePerformance(period)
  const attribution = useAttribution(period)
  const trades = usePortfolioTrades()
  const limits = useRiskLimits()
  const history = useRiskHistory()
  const capitalOff = useCapitalOff()

  const s = sourced(summary.data)
  const brokerRows = sourced(brokerOrders.data) ?? []
  const pos = sourced(positions.data) ?? []
  const p = sourced(perf.data)
  const lim = sourced(limits.data)
  const alloc = sourced(allocation.data)

  const curve = useMemo(() => {
    const pts = (equity.data ?? []).map((e) => ({ t: parseTs(e.ts) ?? 0, equity: e.equity }))
    if (!pts.length) return []
    const end = pts.at(-1)!.t
    const start = period === "YTD" ? new Date(new Date(end).getFullYear(), 0, 1).getTime() : end - SPAN[period]
    const inSpan = pts.filter((x) => x.t >= start)
    const use = inSpan.length >= 2 ? inSpan : pts.slice(-2)
    const bars = benchmark.data ?? []
    const b0 = spy && bars.length ? bars.find((b) => b.time * 1000 >= use[0].t)?.close : undefined
    return use.map((x) => {
      const bar = spy && b0 ? bars.filter((b) => b.time * 1000 <= x.t).at(-1) : undefined
      return { date: new Date(x.t).toLocaleDateString("en-US", { month: "short", day: "numeric" }), equity: x.equity, benchmark: bar && b0 ? (use[0].equity * bar.close) / b0 : undefined }
    })
  }, [equity.data, benchmark.data, period, spy])

  const value = s?.equity ?? null
  const first = curve[0]?.equity
  const change = value !== null && first ? value - first : null
  const changePct = change !== null && first ? (change / first) * 100 : null
  const investedF = s && s.equity ? s.invested / s.equity : null
  const openRisk = pos.reduce((a, x) => a + (x.open_risk_fraction ?? 0), 0)
  const unrealized = pos.reduce((a, x) => a + (x.unrealized_pnl ?? 0), 0)
  const maxPos = lim?.limits.max_open_positions ?? null

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <PageAlerts />
      <MissingReads reads={{ "fund summary": summary, "value history": equity, "allocation and limits": allocation }} />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Portfolio</h1>
          <p className="text-sm text-muted-foreground">What we own and how it performs</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Toggle size="sm" variant="outline" pressed={spy} onPressedChange={setSpy}>SPY</Toggle>
          <ToggleGroup value={[period]} onValueChange={(v) => v[0] && setPeriod(v[0] as Period)} variant="outline" size="sm" className="flex-wrap">
            {PERIODS.map((x) => <ToggleGroupItem key={x} value={x}>{PERIOD_LABEL[x]}</ToggleGroupItem>)}
          </ToggleGroup>
        </div>
      </div>

      <section className="flex flex-col gap-3">
        <span className="text-sm text-muted-foreground">Total value</span>
        {summary.isPending ? <Skeleton className="h-10 w-56" /> : value === null ? <span className="text-4xl font-semibold text-muted-foreground">—</span> : <AnimatedNumber value={value} format={(v) => money(v)} className="text-4xl font-semibold tracking-tight tabular-nums" />}
        <span className="flex items-center gap-2 text-sm">
          {change !== null ? <><Delta value={change} kind="amount" /><Delta value={changePct ?? 0} /></> : <span className="text-muted-foreground">—</span>}
          <span className="text-muted-foreground">{SINCE[period]}</span>
          {spy && p?.benchmark?.return_fraction != null && <span className="text-muted-foreground">· SPY {pct(p.benchmark.return_fraction, 2)}</span>}
        </span>
        {investedF !== null && (
          <div className="flex max-w-xl flex-col gap-1.5">
            <div className="flex h-2 overflow-hidden rounded-full bg-muted"><div className="bg-chart-4" style={{ width: `${investedF * 100}%` }} /></div>
            <div className="flex justify-between text-xs text-muted-foreground tabular-nums"><span>Invested {pct(investedF)}</span><span>Cash {pct(1 - investedF)}</span></div>
          </div>
        )}
      </section>

      <section className="grid grid-cols-2 gap-4 md:grid-cols-5">
        {[
          ["Invested", pct(investedF)],
          ["Cash", s ? money(s.cash) : "—", lim ? `min ${pct(lim.limits.min_cash_reserve_fraction, 0)}` : undefined],
          ["Positions", s ? `${s.positions_count}${maxPos ? ` / ${maxPos}` : ""}` : "—"],
          ["Realized today", s?.realized_pnl_today != null ? money(s.realized_pnl_today) : "—"],
          ["Open risk", pos.length ? pct(openRisk) : "—", "loss to every stop"],
        ].map(([k, v, d]) => (
          <Card key={k} size="sm"><CardHeader><CardDescription>{k}</CardDescription><CardTitle className="text-xl font-semibold tabular-nums">{v}</CardTitle>{d && <span className="text-xs text-muted-foreground">{d}</span>}</CardHeader></Card>
        ))}
      </section>

      <Tabs value={tab} onValueChange={(v) => setTab(String(v))}>
        <TabsList><TabsTrigger value="positions">Positions</TabsTrigger><TabsTrigger value="activity">Activity</TabsTrigger><TabsTrigger value="performance">Performance</TabsTrigger><TabsTrigger value="risk">Risk</TabsTrigger></TabsList>

        <TabsContent value="positions" className="mt-4">
          <Card>
            <CardContent className="px-0">
              {positions.isPending ? <Skeleton className="mx-6 h-40" /> : readFailed(positions) ? <NotLoaded what="The positions" query={positions} /> : pos.length === 0 ? (
                <Empty className="py-10"><EmptyHeader><EmptyTitle>No positions</EmptyTitle><EmptyDescription>Open positions appear here once an order fills.</EmptyDescription></EmptyHeader></Empty>
              ) : (
                <Table>
                  <TableHeader><TableRow><TableHead className="pl-6">Instrument</TableHead><TableHead className="text-right">Qty</TableHead><TableHead className="text-right">Last</TableHead><TableHead className="text-right">Value</TableHead><TableHead className="text-right">Weight</TableHead><TableHead className="text-right">P&L</TableHead><TableHead className="text-right">Risk to stop</TableHead><TableHead className="w-12 pr-6" /></TableRow></TableHeader>
                  <TableBody>
                    {pos.map((x) => (
                      <TableRow key={x.ticker} className="cursor-pointer" onClick={() => navigate(instrumentPath(x.ticker))}>
                        <TableCell className="pl-6 font-medium">{x.ticker}</TableCell>
                        <TableCell className="text-right tabular-nums">{x.qty}</TableCell>
                        <TableCell className="text-right tabular-nums">{x.current_price != null ? `$${x.current_price.toFixed(2)}` : "—"}</TableCell>
                        <TableCell className="text-right tabular-nums">{x.market_value != null ? money(x.market_value) : "—"}</TableCell>
                        <TableCell className="text-right tabular-nums">{pct(x.weight)}</TableCell>
                        <TableCell className="text-right">{x.unrealized_pnl != null ? <span className="flex flex-col items-end"><Delta value={x.unrealized_pnl} kind="amount" />{x.unrealized_pnl_fraction != null && <Delta value={x.unrealized_pnl_fraction * 100} className="text-xs" />}</span> : "—"}</TableCell>
                        <TableCell className="text-right tabular-nums">{x.open_risk != null ? money(x.open_risk) : "—"}</TableCell>
                        <TableCell className="pr-6" onClick={(e) => e.stopPropagation()}>
                          <DropdownMenu>
                            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${x.ticker}`} />}><MoreHorizontalIcon /></DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-52">
                              <DropdownMenuItem onClick={() => setSell(toRef(x))}>Sell…</DropdownMenuItem>
                              <DropdownMenuItem onClick={() => setExits(toRef(x))}>Modify stop & target…</DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem render={<Link to={instrumentPath(x.ticker)} />}>Open instrument</DropdownMenuItem>
                              <DropdownMenuItem render={<Link to={`${PATH.decisions}?tab=history&instrument=${x.ticker}`} />}>Decision history</DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                  <TableFooter><TableRow><TableCell className="pl-6" colSpan={5}>Unrealized P&L</TableCell><TableCell className="text-right"><Delta value={unrealized} kind="amount" /></TableCell><TableCell colSpan={2} /></TableRow></TableFooter>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="activity" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle>Broker activity</CardTitle>
              <CardDescription>Every order on the broker account, newest first. Office marks the ones the agents placed; External ones came from the broker dashboard or an earlier install.</CardDescription>
            </CardHeader>
            <CardContent className="px-0">
              {brokerOrders.isPending ? <Skeleton className="mx-6 h-40" /> : readFailed(brokerOrders) ? <NotLoaded what="The broker orders" query={brokerOrders} /> : brokerRows.length === 0 ? (
                <Empty className="py-10"><EmptyHeader><EmptyTitle>No broker orders</EmptyTitle><EmptyDescription>Orders appear here once one is sent to the broker.</EmptyDescription></EmptyHeader></Empty>
              ) : (
                <Table>
                  <TableHeader><TableRow><TableHead className="pl-6">Submitted</TableHead><TableHead>Instrument</TableHead><TableHead>Side</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Qty</TableHead><TableHead className="text-right">Filled</TableHead><TableHead className="text-right">Price</TableHead><TableHead>Status</TableHead><TableHead className="pr-6">Source</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {brokerRows.map((o) => (
                      <TableRow key={o.id} className={o.parent_id ? "text-muted-foreground" : undefined}>
                        <TableCell className="pl-6 tabular-nums">{o.parent_id ? "leg" : fmtWhen(o.submitted_at)}</TableCell>
                        <TableCell className="font-medium">{o.symbol ?? "-"}</TableCell>
                        <TableCell className="capitalize">{o.side ?? "-"}</TableCell>
                        <TableCell className="capitalize">{(o.order_type ?? "-").replace("_", " ")}</TableCell>
                        <TableCell className="text-right tabular-nums">{o.qty ?? "-"}</TableCell>
                        <TableCell className="text-right tabular-nums">{o.filled_qty ?? 0}</TableCell>
                        <TableCell className="text-right tabular-nums">{orderPrice(o)}</TableCell>
                        <TableCell className="capitalize">{o.status.replace("_", " ")}</TableCell>
                        <TableCell className="pr-6">{o.ours ? "Office" : "External"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="performance" className="mt-4 flex flex-col gap-4">
          <EquityChart data={curve} period={PERIOD_LABEL[period]} compare={spy} height={260} controls={false} />
          <Card>
            <CardHeader><CardTitle>Metrics</CardTitle><CardDescription>Over {SINCE[period].replace(/^(today|this |in |since )/, (m) => (m === "today" ? "today" : m === "since " ? "since " : m))}</CardDescription></CardHeader>
            <CardContent>
              {p ? (
                <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm md:grid-cols-4">
                  {([["Return", pct(p.return_fraction, 2)], ["Max drawdown", pct(p.max_drawdown_fraction, 2)], ["Volatility", pct(p.volatility_annualized)], ["Sharpe", p.sharpe?.toFixed(2) ?? "—"], ["Win rate", pct(p.win_rate, 0)], ["Profit factor", p.profit_factor?.toFixed(2) ?? "—"], ["Expectancy", p.expectancy != null ? money(p.expectancy) : "—"], ["Closed trades", String(p.trades_closed)]] as [string, string][]).map(([k, v]) => <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd className="font-medium tabular-nums">{v}</dd></div>)}
                </dl>
              ) : readFailed(perf) ? <NotLoaded what="The metrics" query={perf} /> : <p className="text-sm text-muted-foreground">Loading…</p>}
              {p?.insufficient.length ? <p className="mt-3 text-xs text-muted-foreground">Not enough history for {p.insufficient.map((i) => i.metric).join(", ")}.</p> : null}
            </CardContent>
          </Card>
          {readFailed(attribution) && <NotLoaded what="The attribution" query={attribution} className="border py-8" />}
          <Attribution data={sourced(attribution.data)} />
          <Card>
            <CardHeader><CardTitle>Closed trades</CardTitle><CardDescription>What happened, and how the agent and you judge the decision</CardDescription></CardHeader>
            <CardContent className="px-0">
              {(() => {
                const closed = (trades.data?.trades ?? []).filter((t) => t.closed_ts).sort((a, b) => (parseTs(b.closed_ts) ?? 0) - (parseTs(a.closed_ts) ?? 0))
                if (readFailed(trades)) return <NotLoaded what="The trades" query={trades} />
                if (trades.isPending) return <Skeleton className="mx-6 h-24" />
                if (!closed.length) return <p className="px-6 text-sm text-muted-foreground">No closed trades yet.</p>
                return (
                  <>
                  <Table>
                    <TableHeader><TableRow><TableHead className="pl-6">Instrument</TableHead><TableHead>Closed</TableHead><TableHead className="text-right">P&L</TableHead><TableHead className="text-right">R</TableHead><TableHead>Proposed by</TableHead><TableHead className="pr-6" /></TableRow></TableHeader>
                    <TableBody>
                      {closed.slice(0, closedShown).map((t) => (
                        <TableRow key={t.id}>
                          <TableCell className="pl-6 font-medium">{t.ticker}</TableCell>
                          <TableCell className="text-muted-foreground">{fmtDay(t.closed_ts)}</TableCell>
                          <TableCell className="text-right">{t.pnl != null ? <Delta value={t.pnl} kind="amount" /> : "—"}</TableCell>
                          <TableCell className="text-right tabular-nums">{t.r_multiple?.toFixed(1) ?? "—"}</TableCell>
                          <TableCell>{t.proposed_by ? <AgentAvatar actor={t.proposed_by} size="sm" showName /> : "—"}</TableCell>
                          <TableCell className="pr-6 text-right"><Button variant="ghost" size="xs" onClick={() => setReviewing({ id: t.id, ticker: t.ticker })}>Reviews</Button><Button variant="ghost" size="xs" nativeButton={false} render={<Link to={`${PATH.decisions}?tab=history&instrument=${t.ticker}`} />}>Decision history</Button></TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {closed.length > closedShown && <Button variant="ghost" size="sm" className="mx-auto mt-2 flex" onClick={() => setClosedShown((n) => n + 12)}>Show older trades</Button>}
                  </>
                )
              })()}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="risk" className="mt-4 flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Limits</CardTitle>
              <CardDescription>{lim ? `Version ${lim.version}${lim.updated_ts ? ` · ${fmtWhen(lim.updated_ts)}` : ""}${lim.updated_by ? ` · ${lim.updated_by === "luca" ? "you" : lim.updated_by}` : ""}` : readFailed(limits) ? "The limits could not be loaded" : "Loading…"}</CardDescription>
              {lim && <CardAction><EditLimits current={lim.limits} bounds={lim.bounds} disabled={capitalOff} /></CardAction>}
            </CardHeader>
            <CardContent className="grid gap-6 md:grid-cols-2">
              {lim?.usage.filter((u) => u.current !== null).map((u) => {
                const name = u.limit as LimitName
                const fr = isFraction(name)
                return <LimitBar key={u.limit} label={LIMIT_LABEL[name] ?? u.limit} value={(u.current ?? 0) * (fr ? 100 : 1)} limit={u.threshold * (fr ? 100 : 1)} scale={fr ? Math.max(100, u.threshold * 150) : Math.max(u.threshold * 1.5, (u.current ?? 0) * 1.1)} kind={name.startsWith("min_") ? "min" : "max"} format={fr ? undefined : (v) => v.toFixed(name === "min_risk_reward_ratio" ? 1 : 0)} detail={u.detail ?? undefined} />
              })}
            </CardContent>
          </Card>
          {alloc && (
            <Card>
              <CardHeader><CardTitle>Allocation</CardTitle><CardDescription>By sector and position, against their limits</CardDescription></CardHeader>
              <CardContent className="grid gap-6 md:grid-cols-2">
                <div className="flex flex-col gap-4">{alloc.by_sector.map((r) => <LimitBar key={r.sector} label={r.sector} value={r.weight * 100} limit={(r.limit ?? 0.3) * 100} />)}</div>
                <div className="flex flex-col gap-4">{alloc.by_position.slice(0, 8).map((r) => <LimitBar key={r.ticker} label={r.ticker} value={r.weight * 100} limit={(r.limit ?? 0.1) * 100} scale={Math.max(20, (r.limit ?? 0.1) * 150)} />)}</div>
              </CardContent>
            </Card>
          )}
          <Card>
            <CardHeader><CardTitle>History</CardTitle><CardDescription>Every change, with who and why</CardDescription></CardHeader>
            <CardContent className="flex flex-col">
              {(sourced(history.data) ?? []).slice(0, 10).map((h, i) => (
                <div key={h.version} className={i ? "flex flex-col gap-1 border-t py-3" : "flex flex-col gap-1 py-3"}>
                  <span className="flex items-center gap-2 text-sm"><span className="font-medium">Version {h.version}</span><span className="text-muted-foreground">{fmtWhen(h.ts)} · {h.actor === "luca" ? "you" : h.actor}</span></span>
                  <span className="text-sm">{Object.keys(h.after).map((k) => `${LIMIT_LABEL[k as LimitName] ?? k} ${fmtLimit(k, h.before[k as LimitName])} → ${fmtLimit(k, h.after[k as LimitName])}`).join(" · ")}</span>
                  <span className="text-xs text-muted-foreground">“{h.reason}”</span>
                </div>
              ))}
              {readFailed(history) && <NotLoaded what="The history" query={history} />}
              {sourced(history.data)?.length === 0 && <p className="text-sm text-muted-foreground">No changes yet.</p>}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <TradeReviewsSheet trade={reviewing} onClose={() => setReviewing(null)} />
      <SellFlow position={sell} open={!!sell} onOpenChange={(o) => !o && setSell(null)} />
      <ExitsFlow position={exits} open={!!exits} onOpenChange={(o) => !o && setExits(null)} />
    </div>
  )
}

const fmtLimit = (k: string, v: number | undefined) => (v === undefined ? "—" : isFraction(k) ? `${(v * 100).toFixed(1)}%` : String(v))

function Attribution({ data }: { data: { by_position: { ticker: string; pnl: number; contribution_fraction: number }[]; by_sector: { sector: string; pnl: number; contribution_fraction: number }[]; by_agent: { agent: string; pnl: number; contribution_fraction: number; trades: number }[] } | null }) {
  const [by, setBy] = useState<"position" | "sector" | "agent">("position")
  if (!data) return null
  const rows = by === "position" ? data.by_position.map((r) => ({ k: r.ticker, pnl: r.pnl, f: r.contribution_fraction })) : by === "sector" ? data.by_sector.map((r) => ({ k: r.sector, pnl: r.pnl, f: r.contribution_fraction })) : data.by_agent.map((r) => ({ k: r.agent, pnl: r.pnl, f: r.contribution_fraction }))
  const max = Math.max(...rows.map((r) => Math.abs(r.pnl)), 1)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Attribution</CardTitle><CardDescription>Unrealized and realized P&L</CardDescription>
        <CardAction><ToggleGroup value={[by]} onValueChange={(v) => v[0] && setBy(v[0] as typeof by)} variant="outline" size="sm"><ToggleGroupItem value="position">Position</ToggleGroupItem><ToggleGroupItem value="sector">Sector</ToggleGroupItem><ToggleGroupItem value="agent">Agent</ToggleGroupItem></ToggleGroup></CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5">
        {rows.slice(0, 10).map((r) => (
          <div key={r.k} className="grid grid-cols-[8rem_1fr_6rem] items-center gap-3 text-sm">
            <span className="truncate">{by === "agent" ? <AgentAvatar actor={r.k} size="sm" showName /> : r.k}</span>
            <div className="h-2 rounded-full bg-muted"><div className={r.pnl >= 0 ? "h-2 rounded-full bg-success" : "h-2 rounded-full bg-destructive"} style={{ width: `${(Math.abs(r.pnl) / max) * 100}%` }} /></div>
            <Delta value={r.pnl} kind="amount" className="justify-end" />
          </div>
        ))}
      </CardContent>
      <CardFooter className="text-xs text-muted-foreground">Colour shows direction; the sign is always written.</CardFooter>
    </Card>
  )
}

/** Edit limits (F8): step 1 values + reason, step 2 before → after, then Confirm & apply. */
function EditLimits({ current, bounds, disabled }: { current: Record<LimitName, number>; bounds: Partial<Record<LimitName, { min: number; max: number }>>; disabled: string | null }) {
  const update = useUpdateRiskLimits()
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<1 | 2>(1)
  const [vals, setVals] = useState<Record<string, string>>({})
  const [reason, setReason] = useState("")
  const shown = (k: LimitName) => vals[k] ?? (isFraction(k) ? (current[k] * 100).toString() : String(current[k]))
  const parsed = (k: LimitName) => { const n = Number(shown(k)); return isFraction(k) ? n / 100 : n }
  const changed = LIMIT_NAMES.filter((k) => parsed(k) !== current[k])
  const invalid = LIMIT_NAMES.filter((k) => { const b = bounds[k]; const v = parsed(k); return !Number.isFinite(v) || (b && (v < b.min || v > b.max)) })
  const reset = () => { setStep(1); setVals({}); setReason("") }
  return (
    <>
      <Button variant="outline" size="sm" disabled={!!disabled} title={disabled ?? undefined} onClick={() => { reset(); setOpen(true) }}>Edit limits</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>{step === 1 ? "Edit risk limits" : "Review before applying"}</DialogTitle><DialogDescription>{step === 1 ? "The risk gate checks every order against these values." : "Unchanged rows are dimmed. Changes apply to the next orders."}</DialogDescription></DialogHeader>
          {step === 1 ? (
            <div className="flex flex-col gap-3">
              {LIMIT_NAMES.map((k) => (
                <Field key={k} orientation="horizontal" className="justify-between">
                  <FieldLabel className="flex-1">{LIMIT_LABEL[k]}</FieldLabel>
                  <Input className={changed.includes(k) ? "w-28 ring-2 ring-ring" : "w-28"} inputMode="decimal" value={shown(k)} aria-invalid={invalid.includes(k)} onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))} />
                  <span className="w-6 text-xs text-muted-foreground">{isFraction(k) ? "%" : ""}</span>
                </Field>
              ))}
              <Field><FieldLabel>Reason</FieldLabel><Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Required — kept in the history." /></Field>
            </div>
          ) : (
            <Table>
              <TableHeader><TableRow><TableHead>Limit</TableHead><TableHead className="text-right">Before</TableHead><TableHead className="text-right">After</TableHead></TableRow></TableHeader>
              <TableBody>{LIMIT_NAMES.map((k) => <TableRow key={k} className={changed.includes(k) ? "" : "opacity-50"}><TableCell>{LIMIT_LABEL[k]}</TableCell><TableCell className="text-right tabular-nums">{fmtLimit(k, current[k])}</TableCell><TableCell className="text-right font-medium tabular-nums">{fmtLimit(k, parsed(k))}</TableCell></TableRow>)}</TableBody>
            </Table>
          )}
          <DialogFooter>
            {step === 2 && <Button variant="ghost" onClick={() => setStep(1)}>Back</Button>}
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            {step === 1 ? (
              <Button disabled={!changed.length || invalid.length > 0 || reason.trim().length < 5} onClick={() => setStep(2)}>Review</Button>
            ) : (
              <Button disabled={update.isPending} onClick={() => update.mutate({ limits: Object.fromEntries(changed.map((k) => [k, parsed(k)])), reason: reason.trim(), confirm: true }, { onSuccess: (r) => r.ok && setOpen(false) })}>Confirm & apply</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
