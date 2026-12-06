import { useMemo, useState } from "react"
import { Link, useParams, useSearchParams } from "react-router-dom"
import { MessageSquareIcon, PlusIcon, SettingsIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Skeleton } from "@/ds/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { ChatThread } from "@/ds/blocks/chat"
import { ToolCallRow } from "@/ds/blocks/agents"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { useCrumbs } from "@/app/shell/page-meta"
import { PageAlerts } from "@/app/shell/page-alerts"
import { instrumentPath, PATH, settingsPath } from "@/app/routes"
import { useUi } from "@/app/ui-state"
import { AssignTaskDialog } from "@/app/agents/assign-task"
import { DAYS, useTeam } from "@/app/agents/team"
import { StatusBadge } from "@/app/pages/agents"
import { useBridge } from "@/features/bridge/state"
import { PERIOD_LABEL, useChat, useChatTopics, useToolCalls, useUsage, type UsagePeriod } from "@/features/office/hooks"
import { useProposals } from "@/features/dossier/hooks"
import { useCycles } from "@/lib/runtime/hooks"
import { fmtAge, fmtMoney, fmtVolume, fmtWhen, parseTs } from "@/lib/format"
import { okData, sourced } from "@/app/data/read"
import { cn } from "cn"

const PERIODS: UsagePeriod[] = ["today", "7d", "30d"]
const CYCLE: Record<string, { label: string; tone: Tone }> = { open: { label: "Running", tone: "secondary" }, closed: { label: "Delivered", tone: "outline" }, failed: { label: "Failed", tone: "destructive" }, merged: { label: "Merged", tone: "muted" } }
const PROPOSAL: Record<string, Tone> = { pending: "warning", approved: "success", rejected: "muted", deferred: "outline" }

const summarize = (v: unknown): string => {
  if (!v || typeof v !== "object") return v == null ? "" : String(v)
  return Object.entries(v as Record<string, unknown>).slice(0, 3).map(([k, x]) => `${k} ${typeof x === "object" ? "…" : String(x)}`).join(" · ")
}

/** Agent detail (DECISIONS §17): one agent, what it is doing, what it said, the tools it called and what it costs. Same page for core agents and desks. */
export function AgentDetailPage() {
  const agent = decodeURIComponent(useParams().agent ?? "")
  const who = resolveActor(agent)
  const mobile = useIsMobile()
  const [params, setParams] = useSearchParams()
  const tab = params.get("tab") ?? "activity"
  const setTab = (t: string, extra?: Record<string, string>) => setParams(() => new URLSearchParams({ tab: t, ...extra }), { replace: true })
  const [period, setPeriod] = useState<UsagePeriod>("today")
  const [assign, setAssign] = useState(false)
  const ui = useUi()
  const bridge = useBridge()

  const { members, loading } = useTeam("today")
  const m = members.find((x) => x.name === agent) ?? null
  const desk = agent.startsWith("ticker:")
  const ticker = m?.ticker ?? (desk ? agent.slice(7).toUpperCase() : null)
  const pm = agent === "portfolio_manager"
  const title = desk && ticker ? `${ticker} desk` : who.name
  useCrumbs([{ label: "Agents", to: PATH.agents }, { label: title }])

  const usageQ = useUsage(agent, period)
  const tools = useToolCalls(agent)
  const calls = sourced(tools.data) ?? []
  const failures = calls.filter((c) => c.status === "error").length
  const usage = usageQ.data && usageQ.data.source !== "unavailable" ? usageQ.data.data.find((u) => u.agent === agent) ?? usageQ.data.data[0] ?? null : null
  const budget = m?.budget != null ? m.budget * DAYS[period] : null

  const message = () => { bridge.seedComposer(`@${agent} `); ui.setAssistantOpen(true) }

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <PageAlerts />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-4">
          <AgentAvatar actor={agent} size="lg" status={m?.status ?? undefined} />
          <div className="flex flex-col gap-0.5">
            <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">{title}{m?.status && <StatusBadge status={m.status} />}</h1>
            <p className="text-sm text-muted-foreground">{[m?.role, desk || (!pm && agent !== "bridge") ? "Reports to the Portfolio Manager" : pm ? "Decides for you, within your limits" : null, m?.model].filter(Boolean).join(" · ") || (loading ? "…" : "")}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {ticker && <Button variant="outline" size="sm" nativeButton={false} render={<Link to={instrumentPath(ticker)} />}>Open {ticker}</Button>}
          <Button variant="outline" size="sm" onClick={message}><MessageSquareIcon />Message</Button>
          <Button size="sm" onClick={() => setAssign(true)}><PlusIcon />Assign task</Button>
          <Button variant="ghost" size="icon-sm" aria-label="Agent settings" title="Settings › Agents" nativeButton={false} render={<Link to={settingsPath("agents")} />}><SettingsIcon /></Button>
        </div>
      </div>

      {m?.now && <p className="text-sm"><span className="text-muted-foreground">Now · </span>{m.now}</p>}

      <section className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[
          ["Cost today", m?.usage ? fmtMoney(m.usage.cost) : "—", m?.budget ? `of ${fmtMoney(m.budget)} daily budget` : undefined, !!(m?.usage && m.budget && m.usage.cost > m.budget)],
          ["Tokens today", m?.usage ? `${fmtVolume(m.usage.tokens_in)} in · ${fmtVolume(m.usage.tokens_out)} out` : "—", undefined, false],
          ["Tool calls", tools.data?.source === "unavailable" ? "—" : String(calls.length), failures ? `${failures} failed` : tools.data?.source === "unavailable" ? "Not exposed yet" : "None failed", failures > 0],
          ["Last activity", m?.lastActivity ? fmtAge(parseTs(m.lastActivity)) : "—", undefined, false],
        ].map(([k, v, d, warn]) => (
          <Card key={String(k)} size="sm"><CardHeader><CardDescription>{k}</CardDescription><CardTitle className="text-base font-semibold tabular-nums">{loading ? <Skeleton className="h-5 w-16" /> : v}</CardTitle>{d && (k === "Tool calls" && failures ? <button type="button" className="justify-self-start text-xs text-warning hover:underline" onClick={() => setTab("tools", { filter: "errors" })}>{d}</button> : <span className={cn("text-xs", warn ? "text-warning" : "text-muted-foreground")}>{d}</span>)}</CardHeader></Card>
        ))}
      </section>

      <Tabs value={tab} onValueChange={(v) => setTab(String(v))}>
        <TabsList><TabsTrigger value="activity">Activity</TabsTrigger><TabsTrigger value="conversations">Conversations</TabsTrigger><TabsTrigger value="tools">Tool calls</TabsTrigger><TabsTrigger value="costs">Costs</TabsTrigger></TabsList>
        <TabsContent value="activity" className="mt-4"><Activity agent={agent} ticker={ticker} pm={pm} /></TabsContent>
        <TabsContent value="conversations" className="mt-4"><Conversations agent={agent} mobile={mobile} onMessage={message} /></TabsContent>
        <TabsContent value="tools" className="mt-4">
          <ToolCalls loading={tools.isPending} note={tools.data?.source === "unavailable" ? tools.data.note : null} calls={calls} errorsOnly={params.get("filter") === "errors"} onFilter={(e) => setTab("tools", e ? { filter: "errors" } : {})} />
        </TabsContent>
        <TabsContent value="costs" className="mt-4 flex flex-col gap-4">
          <ToggleGroup value={[period]} onValueChange={(v) => v[0] && setPeriod(v[0] as UsagePeriod)} variant="outline" size="sm" className="self-start" aria-label="Period">
            {PERIODS.map((p) => <ToggleGroupItem key={p} value={p}>{PERIOD_LABEL[p]}</ToggleGroupItem>)}
          </ToggleGroup>
          {usageQ.isPending ? <Skeleton className="h-24" /> : !usage ? (
            <Empty className="border py-8"><EmptyHeader><EmptyTitle>Costs are not exposed yet</EmptyTitle><EmptyDescription>Tokens and costs for this agent show here once the Runtime exposes them.</EmptyDescription></EmptyHeader></Empty>
          ) : (
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              {[["Cost", fmtMoney(usage.cost), budget ? `of ${fmtMoney(budget)} budget · ${Math.round((usage.cost / budget) * 100)}%` : "No budget set"], ["Model calls", usage.calls ? String(usage.calls) : "—"], ["Tokens in", fmtVolume(usage.tokens_in)], ["Tokens out", fmtVolume(usage.tokens_out)]].map(([k, v, d]) => (
                <Card key={k} size="sm"><CardHeader><CardDescription>{k}</CardDescription><CardTitle className="text-xl font-semibold tabular-nums">{v}</CardTitle>{d && <span className={cn("text-xs", budget && usage.cost > budget && k === "Cost" ? "text-warning" : "text-muted-foreground")}>{d}</span>}</CardHeader></Card>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <AssignTaskDialog agent={agent} ticker={ticker} open={assign} onOpenChange={setAssign} />
    </div>
  )
}

function Activity({ agent, ticker, pm }: { agent: string; ticker: string | null; pm: boolean }) {
  const cycles = useCycles(ticker)
  const proposals = useProposals(pm ? { status: "pending" } : ticker ? { ticker } : {})
  const props = okData(proposals.data) ?? []
  const mine = pm ? props : props.filter((p) => p.agent === agent || p.ticker === ticker)
  const recent = cycles.data ?? []
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section className="flex min-w-0 flex-col gap-3">
        <h2 className="text-base font-medium">Recent tasks</h2>
        {!ticker ? <p className="text-sm text-muted-foreground">Task history per core agent is not exposed yet; its tool calls and conversations are in the other tabs.</p> : cycles.isPending ? <Skeleton className="h-32" /> : recent.length === 0 ? <p className="text-sm text-muted-foreground">No tasks yet.</p> : (
          <div className="flex flex-col">
            {recent.map((c, i) => {
              const s = CYCLE[c.status] ?? { label: c.status, tone: "outline" as Tone }
              return (
                <div key={c.id} className={cn("flex items-center gap-3 py-2.5", i > 0 && "border-t")}>
                  <span className="w-24 shrink-0 text-xs text-muted-foreground tabular-nums">{fmtWhen(c.opened_ts)}</span>
                  <span className="min-w-0 flex-1 truncate text-sm">Analysis cycle #{c.id}{c.outcome ? ` · ${c.outcome}` : ""}</span>
                  <ToneBadge tone={s.tone}>{s.label}</ToneBadge>
                </div>
              )
            })}
          </div>
        )}
      </section>
      <section className="flex min-w-0 flex-col gap-3">
        <div className="flex items-baseline justify-between"><h2 className="text-base font-medium">{pm ? "Proposals in its queue" : "Proposals to the PM"}</h2><Link to={PATH.decisions} className="text-xs text-muted-foreground hover:text-foreground hover:underline">Decisions</Link></div>
        {proposals.isPending ? <Skeleton className="h-32" /> : mine.length === 0 ? <p className="text-sm text-muted-foreground">{pm ? "No proposal is waiting." : "No proposals yet."}</p> : (
          <div className="flex flex-col">
            {mine.slice(0, 8).map((p, i) => (
              <Link key={p.id} to={instrumentPath(p.ticker)} className={cn("flex items-center gap-3 py-2.5 hover:bg-muted/50", i > 0 && "border-t")}>
                <span className="w-16 shrink-0 text-sm font-medium">{p.ticker}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{[p.direction, p.conviction != null ? `conviction ${Math.round(p.conviction * 100)}%` : null, p.submitted_ts ? fmtWhen(p.submitted_ts) : null].filter(Boolean).join(" · ")}</span>
                <ToneBadge tone={PROPOSAL[p.status] ?? "outline"}>{p.status.charAt(0).toUpperCase() + p.status.slice(1)}</ToneBadge>
              </Link>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

/** Read-only history (AD5): writing goes through the Assistant, so there is no second chat. */
function Conversations({ agent, mobile, onMessage }: { agent: string; mobile: boolean; onMessage: () => void }) {
  const topicsQ = useChatTopics(agent)
  const topics = sourced(topicsQ.data) ?? []
  const [sel, setSel] = useState<string | null>(null)
  const topic = sel ?? topics[0]?.topic ?? null
  const chat = useChat(agent, topic)
  const messages = useMemo(() => (chat.data ?? []).map((x) => ({ id: String(x.id), actor: x.author, text: x.text, time: fmtWhen(x.ts) })), [chat.data])
  if (topicsQ.isPending) return <Skeleton className="h-48" />
  if (topicsQ.isError) return <Empty className="border py-8"><EmptyHeader><EmptyTitle>Couldn't load the conversations</EmptyTitle><EmptyDescription>The Runtime did not answer for this agent's chats. They come back on the next refresh.</EmptyDescription></EmptyHeader></Empty>
  if (topics.length === 0) return <Empty className="border py-8"><EmptyHeader><EmptyTitle>No conversations yet</EmptyTitle><EmptyDescription>What this agent receives and sends shows here.</EmptyDescription></EmptyHeader></Empty>
  return (
    <div className={cn("grid gap-4", !mobile && "grid-cols-[16rem_1fr]")}>
      <div className="flex flex-col gap-1">
        {topics.map((t) => (
          <button key={t.topic} type="button" onClick={() => setSel(t.topic)} className={cn("flex flex-col rounded-lg px-3 py-2 text-left hover:bg-muted", t.topic === topic && "bg-muted")}>
            <span className="flex items-center justify-between gap-2"><span className="truncate text-sm font-medium">{t.topic === "cockpit" ? "With you" : t.title}</span><span className="text-xs text-muted-foreground tabular-nums">{t.message_count}</span></span>
            {t.last_message && <span className="truncate text-xs text-muted-foreground">{t.last_message.text}</span>}
          </button>
        ))}
        {topicsQ.data?.source === "derived" && <p className="px-3 pt-2 text-xs text-muted-foreground">List rebuilt from recent cycles and the watchlist.</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-4 rounded-xl border p-4">
        {chat.isPending ? <Skeleton className="h-40" /> : messages.length === 0 ? <p className="text-sm text-muted-foreground">No messages in this conversation.</p> : <ChatThread messages={messages} />}
        <div className="flex items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">Read-only: you write to agents through the Assistant.<Button variant="outline" size="sm" onClick={onMessage}><MessageSquareIcon />Message</Button></div>
      </div>
    </div>
  )
}

function ToolCalls({ loading, note, calls, errorsOnly, onFilter }: { loading: boolean; note: string | null; calls: { id: number; tool: string; status: "running" | "ok" | "error"; ts: string; duration_ms: number | null; params: unknown; result: unknown; error: string | null; compacted: { params: boolean; result: boolean } }[]; errorsOnly: boolean; onFilter: (errors: boolean) => void }) {
  if (loading) return <Skeleton className="h-48" />
  if (note) return <Empty className="border py-8"><EmptyHeader><EmptyTitle>Tool calls are not exposed yet</EmptyTitle><EmptyDescription>Each call with its input and output shows here once the Runtime exposes them.</EmptyDescription></EmptyHeader></Empty>
  const shown = errorsOnly ? calls.filter((c) => c.status === "error") : calls
  const errors = calls.filter((c) => c.status === "error").length
  return (
    <div className="flex flex-col gap-3">
      <ToggleGroup value={[errorsOnly ? "errors" : "all"]} onValueChange={(v) => v[0] && onFilter(v[0] === "errors")} variant="outline" size="sm" className="self-start">
        <ToggleGroupItem value="all">All · {calls.length}</ToggleGroupItem>
        <ToggleGroupItem value="errors">Errors · {errors}</ToggleGroupItem>
      </ToggleGroup>
      {shown.length === 0 ? <p className="text-sm text-muted-foreground">{errorsOnly ? "No failed calls." : "No tool calls yet."}</p> : (
        <div className="flex flex-col gap-1">
          {shown.map((c) => (
            <ToolCallRow key={c.id} call={{ id: String(c.id), tool: c.tool, summary: c.error ?? summarize(c.params), status: c.status, duration: c.duration_ms != null ? `${c.duration_ms} ms` : undefined, time: fmtWhen(c.ts), input: c.compacted.params ? "Compacted by retention" : c.params ?? undefined, output: c.compacted.result ? "Compacted by retention" : c.result ?? undefined }} />
          ))}
        </div>
      )}
    </div>
  )
}
