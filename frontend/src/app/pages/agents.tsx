import { useState } from "react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import { Card, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentCard } from "@/ds/blocks/agents"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { useCrumbs } from "@/app/shell/page-meta"
import { PageAlerts } from "@/app/shell/page-alerts"
import { MissingReads } from "@/app/data/not-loaded"
import { agentPath, instrumentPath, PATH } from "@/app/routes"
import { OfficeScene } from "@/app/agents/office-scene"
import { AssignTaskDialog } from "@/app/agents/assign-task"
import { OperationalTimeline } from "@/app/timeline/operational-timeline"
import { CORE, DAYS, useTeam, type Member } from "@/app/agents/team"
import { PERIOD_LABEL, type UsagePeriod } from "@/features/office/hooks"
import { fmtAge, fmtMoney, fmtVolume, parseTs } from "@/lib/format"

const STATUS: Record<string, { label: string; tone: Tone }> = { working: { label: "Working", tone: "secondary" }, waiting: { label: "Waiting", tone: "outline" }, idle: { label: "Idle", tone: "muted" } }
const PERIODS: UsagePeriod[] = ["today", "7d", "30d"]
const age = (ts: string | null) => (ts ? fmtAge(parseTs(ts)) : "—")
const name = (m: Member) => (m.kind === "desk" && m.ticker ? `${m.ticker} desk` : resolveActor(m.name).name)

export function StatusBadge({ status }: { status: Member["status"] }) {
  const s = status ? STATUS[status] : null
  return s ? <ToneBadge tone={s.tone}>{s.label}</ToneBadge> : <span className="text-xs text-muted-foreground">—</span>
}

/** Agents (DECISIONS §16): who works on what, the app-level queue, and what it costs. The period drives the whole page. */
export function AgentsPage() {
  useCrumbs([{ label: "Agents" }])
  const mobile = useIsMobile()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const tab = params.get("tab") ?? "team"
  const [period, setPeriod] = useState<UsagePeriod>("today")
  const [assign, setAssign] = useState<Member | null>(null)
  const { members, loading, usageLoading, usageAvailable, notes, reads, agentsKnown } = useTeam(period)

  const count = (s: string) => members.filter((m) => m.status === s).length
  const cost = members.reduce((a, m) => a + (m.usage?.cost ?? 0), 0)
  const budgetDay = members.reduce((a, m) => a + (m.budget ?? 0), 0)
  const budget = budgetDay * DAYS[period]
  const core = CORE.map((c) => members.find((m) => m.name === c || (c === "risk_manager" && m.name === "risk_analyst")) ?? (c === "bridge" ? ASSISTANT : null)).filter((m): m is Member => !!m)
  const specialists = members.filter((m) => m.kind === "specialist" || (m.kind === "core" && !core.includes(m)))
  const desks = members.filter((m) => m.kind === "desk").sort((a, b) => order(a) - order(b) || (a.ticker ?? "").localeCompare(b.ticker ?? ""))
  const running = members.filter((m) => m.status === "working")
  const waiting = members.filter((m) => m.status === "waiting")

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <PageAlerts />
      <MissingReads reads={reads} />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Agents</h1>
          <p className="text-sm text-muted-foreground">Who works on what, what is queued and what it costs</p>
        </div>
        <ToggleGroup value={[period]} onValueChange={(v) => v[0] && setPeriod(v[0] as UsagePeriod)} variant="outline" size="sm" aria-label="Period">
          {PERIODS.map((p) => <ToggleGroupItem key={p} value={p}>{PERIOD_LABEL[p]}</ToggleGroupItem>)}
        </ToggleGroup>
      </div>

      <section className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[["Working", count("working")], ["Waiting", count("waiting")], ["Idle", count("idle")]].map(([k, v]) => (
          <Card key={k} size="sm"><CardHeader><CardDescription>{k}</CardDescription><CardTitle className="text-xl font-semibold tabular-nums">{loading ? <Skeleton className="h-6 w-8" /> : agentsKnown ? v : "—"}</CardTitle></CardHeader></Card>
        ))}
        <Card size="sm">
          <CardHeader>
            <CardDescription>Cost · {PERIOD_LABEL[period]}</CardDescription>
            <CardTitle className="text-xl font-semibold tabular-nums">{usageLoading ? <Skeleton className="h-6 w-16" /> : usageAvailable ? fmtMoney(cost) : "—"}</CardTitle>
            {usageAvailable && budget > 0 && <span className={"text-xs tabular-nums " + (cost > budget ? "text-warning" : "text-muted-foreground")}>of {fmtMoney(budget)} budget · {Math.round((cost / budget) * 100)}%</span>}
          </CardHeader>
        </Card>
      </section>
      {notes.length > 0 && <p className="text-xs text-muted-foreground">{notes.join(" ")}</p>}

      <Tabs value={tab} onValueChange={(v) => setParams((p) => { p.set("tab", String(v)); return p }, { replace: true })}>
        <TabsList><TabsTrigger value="team">Team</TabsTrigger><TabsTrigger value="office">Office</TabsTrigger><TabsTrigger value="queue">Queue</TabsTrigger><TabsTrigger value="costs">Costs</TabsTrigger></TabsList>

        <TabsContent value="team" className="mt-4 flex flex-col gap-6">
          {mobile ? (
            <section className="flex flex-col">{core.map((m, i) => <MemberRow key={m.name} m={m} first={i === 0} />)}</section>
          ) : <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {loading ? [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-40" />) : core.map((m, i) => (
              <Link key={m.name} to={m.name === "bridge" ? PATH.assistant : agentPath(m.name)} className="rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                <AgentCard index={i} seat={{ actor: m.name, role: m.role ?? "", status: m.status ?? undefined, working: m.now ?? undefined, lastActivity: m.lastActivity ? age(m.lastActivity) : undefined, costToday: m.usage ? fmtMoney(m.usage.cost) : undefined, tokensToday: m.usage ? fmtVolume(m.usage.tokens_in + m.usage.tokens_out) : undefined }} onAssign={m.name === "bridge" ? undefined : () => setAssign(m)} />
              </Link>
            ))}
          </section>}

          <section className="flex flex-col gap-3">
            <div className="flex items-baseline justify-between"><h2 className="text-base font-medium">Instrument desks</h2><span className="hidden text-xs text-muted-foreground sm:inline">One agent per instrument, reporting to the Portfolio Manager</span></div>
            {loading ? <Skeleton className="h-48" /> : !agentsKnown ? <p className="text-sm text-muted-foreground">The desks could not be loaded.</p> : desks.length === 0 ? (
              <Empty className="py-8"><EmptyHeader><EmptyTitle>No desks yet</EmptyTitle><EmptyDescription>A desk opens when an instrument joins the watchlist.</EmptyDescription></EmptyHeader></Empty>
            ) : mobile ? (
              <div className="flex flex-col">{desks.map((m, i) => <MemberRow key={m.name} m={m} first={i === 0} />)}</div>
            ) : (
              <Table>
                <TableHeader><TableRow><TableHead>Desk</TableHead><TableHead>Status</TableHead><TableHead>Now doing</TableHead><TableHead className="text-right">Last activity</TableHead><TableHead className="text-right">Cost · {PERIOD_LABEL[period]}</TableHead></TableRow></TableHeader>
                <TableBody>
                  {desks.map((m) => (
                    <TableRow key={m.name} className="group cursor-pointer" onClick={() => navigate(agentPath(m.name))}>
                      <TableCell><span className="flex items-center gap-2"><AgentAvatar actor={m.name} size="sm" status={m.status ?? undefined} /><span className="font-medium">{m.ticker}</span>{m.ticker && <Link to={instrumentPath(m.ticker)} onClick={(e) => e.stopPropagation()} className="text-xs opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-foreground hover:underline">Open instrument</Link>}</span></TableCell>
                      <TableCell><StatusBadge status={m.status} /></TableCell>
                      <TableCell className="max-w-md truncate text-muted-foreground">{m.now ?? "—"}</TableCell>
                      <TableCell className="text-right text-muted-foreground tabular-nums">{age(m.lastActivity)}</TableCell>
                      <TableCell className="text-right tabular-nums">{m.usage ? fmtMoney(m.usage.cost) : "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>

          {specialists.length > 0 && (
            <section className="flex flex-col gap-3">
              <div className="flex items-baseline justify-between"><h2 className="text-base font-medium">Specialists</h2><span className="hidden text-xs text-muted-foreground sm:inline">Shared by every desk</span></div>
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {specialists.map((m) => (
                  <Link key={m.name} to={agentPath(m.name)} className="flex items-center gap-3 rounded-lg border px-3 py-2.5 hover:bg-muted">
                    <AgentAvatar actor={m.name} size="sm" status={m.status ?? undefined} />
                    <span className="flex min-w-0 flex-1 flex-col"><span className="text-sm font-medium">{name(m)}</span><span className="truncate text-xs text-muted-foreground">{m.role ?? m.model ?? ""}</span></span>
                    <span className="text-xs text-muted-foreground tabular-nums">{m.usage ? fmtMoney(m.usage.cost) : "—"}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}
        </TabsContent>

        <TabsContent value="office" className="mt-4">
          {loading ? <Skeleton className="h-96" /> : agentsKnown ? <OfficeScene members={members} /> : <p className="text-sm text-muted-foreground">The state of the agents could not be loaded.</p>}
        </TabsContent>

        <TabsContent value="queue" className="mt-4 flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <h2 className="text-base font-medium">Running now</h2>
            {running.length === 0 ? <p className="text-sm text-muted-foreground">{loading ? "Loading…" : agentsKnown ? "No agent is working right now." : "The state of the agents could not be loaded."}</p> : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {running.map((m) => (
                  <Link key={m.name} to={agentPath(m.name)} className="flex items-start gap-3 rounded-xl border p-4 hover:bg-muted">
                    <AgentAvatar actor={m.name} status="working" />
                    <span className="flex min-w-0 flex-col gap-0.5"><span className="text-sm font-medium">{name(m)}</span><span className="text-sm text-muted-foreground">{m.now ?? "Working"}</span><span className="text-xs text-muted-foreground">Active {age(m.lastActivity)}</span></span>
                  </Link>
                ))}
              </div>
            )}
          </section>
          {waiting.length > 0 && (
            <section className="flex flex-col gap-3">
              <h2 className="text-base font-medium">Waiting</h2>
              <div className="flex flex-col">
                {waiting.map((m, i) => (
                  <Link key={m.name} to={agentPath(m.name)} className={"flex items-center gap-3 py-2.5" + (i ? " border-t" : "")}>
                    <AgentAvatar actor={m.name} size="sm" status="waiting" /><span className="w-28 shrink-0 text-sm font-medium">{name(m)}</span><span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{m.now ?? "Waiting"}</span><span className="text-xs text-muted-foreground tabular-nums">{age(m.lastActivity)}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}
          <OperationalTimeline />
        </TabsContent>

        <TabsContent value="costs" className="mt-4 flex flex-col gap-4">
          {!usageAvailable && !usageLoading ? (
            <Empty className="border py-8"><EmptyHeader><EmptyTitle>Costs are not exposed yet</EmptyTitle><EmptyDescription>Tokens and costs per agent show here once the Runtime exposes them.</EmptyDescription></EmptyHeader></Empty>
          ) : (
            <>
              <Table>
                <TableHeader><TableRow><TableHead>Agent</TableHead><TableHead className="text-right">Calls</TableHead><TableHead className="text-right">Tokens in</TableHead><TableHead className="text-right">Tokens out</TableHead><TableHead className="text-right">Cost</TableHead><TableHead className="w-48">Share</TableHead>{!mobile && <TableHead className="text-right">Budget</TableHead>}</TableRow></TableHeader>
                <TableBody>
                  {members.filter((m) => m.usage && (m.usage.cost > 0 || m.usage.calls > 0)).sort((a, b) => (b.usage?.cost ?? 0) - (a.usage?.cost ?? 0)).map((m) => {
                    const u = m.usage!
                    const share = cost > 0 ? u.cost / cost : 0
                    const cap = m.budget ? m.budget * DAYS[period] : null
                    return (
                      <TableRow key={m.name} className="cursor-pointer" onClick={() => navigate(agentPath(m.name))}>
                        <TableCell><span className="flex items-center gap-2"><AgentAvatar actor={m.name} size="sm" />{name(m)}</span></TableCell>
                        <TableCell className="text-right tabular-nums">{u.calls || (u.tokens_in ? "—" : 0)}</TableCell>
                        <TableCell className="text-right tabular-nums">{fmtVolume(u.tokens_in)}</TableCell>
                        <TableCell className="text-right tabular-nums">{fmtVolume(u.tokens_out)}</TableCell>
                        <TableCell className="text-right tabular-nums">{fmtMoney(u.cost)}</TableCell>
                        <TableCell><span className="flex items-center gap-2"><span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"><span className="block h-full bg-foreground/70" style={{ width: `${share * 100}%` }} /></span><span className="w-10 text-right text-xs text-muted-foreground tabular-nums">{Math.round(share * 100)}%</span></span></TableCell>
                        {!mobile && <TableCell className="text-right tabular-nums">{cap ? <span className={u.cost > cap ? "text-warning" : "text-muted-foreground"}>{fmtMoney(cap)}</span> : "—"}</TableCell>}
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
              <p className="text-xs text-muted-foreground">Cost per day against the daily budget needs a daily breakdown the Runtime does not expose yet; budgets come from Settings › Agents.</p>
            </>
          )}
        </TabsContent>
      </Tabs>

      <AssignTaskDialog agent={assign?.name ?? null} ticker={assign?.ticker} open={!!assign} onOpenChange={(o) => !o && setAssign(null)} />
    </div>
  )
}

function MemberRow({ m, first }: { m: Member; first: boolean }) {
  return (
    <Link to={m.name === "bridge" ? PATH.assistant : agentPath(m.name)} className={"flex items-center gap-3 py-3" + (first ? "" : " border-t")}>
      <AgentAvatar actor={m.name} size="sm" status={m.status ?? undefined} />
      <span className="flex min-w-0 flex-1 flex-col"><span className="text-sm font-medium">{name(m)}</span><span className="truncate text-xs text-muted-foreground">{m.now ?? (m.status ? STATUS[m.status].label : m.role ?? "—")}</span></span>
      <span className="text-xs text-muted-foreground tabular-nums">{m.usage ? fmtMoney(m.usage.cost) : "—"}</span>
    </Link>
  )
}

const ASSISTANT: Member = { name: "bridge", kind: "core", ticker: null, role: "Talks with you; proposes actions you confirm", model: null, status: null, now: null, lastActivity: null, usage: null, budget: null, config: null }
const order = (m: Member) => (m.status === "working" ? 0 : m.status === "waiting" ? 1 : 2)
