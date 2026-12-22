import { useEffect, useMemo, useState } from "react"
import { Link, useParams, useSearchParams } from "react-router-dom"
import { ActivityIcon, BellIcon, ChevronLeftIcon, ChevronRightIcon, Clock3Icon, DatabaseIcon, ListChecksIcon, NewspaperIcon, ShieldCheckIcon, SirenIcon, UsersRoundIcon, WalletCardsIcon, WalletIcon, type LucideIcon } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { Textarea } from "@/ds/ui/textarea"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { ReasonDialog } from "@/ds/blocks/reason-dialog"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge } from "@/ds/identity/status-badge"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { useCrumbs } from "@/app/shell/page-meta"
import { PageAlerts } from "@/app/shell/page-alerts"
import { PATH, settingsPath } from "@/app/routes"
import { sourced } from "@/app/data/read"
import { RiskGateSection } from "@/app/settings/risk"
import { DraftBar, DraftProvider, PendingRestart, ReviewDialog, SettingsGroup, useDraft } from "@/app/settings/draft"
import { backupDb, commandFailure, lineDiff, restorePrompt, updatePrompt } from "@/features/settings/api"
import { useAgentConfigs, useBackups, useExtractors, usePrompt, usePromptHistory, useRefreshCfg, useRuntimeHealth, useSettings } from "@/features/settings/hooks"
import type { DiffLine, SettingItem } from "@/features/settings/types"
import AccountsSection from "@/app/settings/accounts"
import { useRuntime } from "@/lib/runtime/provider"
import { fmtAge, fmtUntil, fmtDateTime, fmtVolume, parseTs } from "@/lib/format"
import { cn } from "cn"
import { AlertsSection } from "@/app/settings/alerts"

type SectionId = "agents" | "accounts" | "market" | "alerts" | "notifications" | "data" | "health" | "risk"
const SECTIONS: { id: SectionId; label: string; icon: LucideIcon; summary: string }[] = [
  { id: "agents", label: "Agents", icon: UsersRoundIcon, summary: "Model, endpoint, effort, budget and prompt of each agent" },
  { id: "accounts", label: "Accounts", icon: WalletIcon, summary: "Broker accounts and who approves orders" },
  { id: "market", label: "Market and schedules", icon: Clock3Icon, summary: "Session hours, timeframe and cycle cadence" },
  { id: "alerts", label: "Alert rules", icon: SirenIcon, summary: "Price, news and risk rules" },
  { id: "risk", label: "Risk gate", icon: ShieldCheckIcon, summary: "Turn each risk gate rule on or off and set its thresholds, per account" },
  { id: "notifications", label: "Notifications", icon: BellIcon, summary: "Where each severity reaches you, quiet hours" },
  { id: "data", label: "Data and storage", icon: DatabaseIcon, summary: "Retention, database size and backups" },
  { id: "health", label: "Runtime health", icon: ActivityIcon, summary: "Version, jobs, recent errors, connections" },
]
const ELSEWHERE: { label: string; page: string; to: string; icon: LucideIcon }[] = [
  { label: "Risk limits", page: "Portfolio", to: `${PATH.settings}/risk`, icon: ShieldCheckIcon },
  { label: "News sources", page: "News", to: `${PATH.news}?tab=sources`, icon: NewspaperIcon },
  { label: "Watchlist", page: "Markets", to: PATH.markets, icon: ListChecksIcon },
  { label: "Costs", page: "Agents", to: `${PATH.agents}?tab=costs`, icon: WalletCardsIcon },
]
const isSection = (s: string | undefined): s is SectionId => SECTIONS.some((x) => x.id === s)
const sectionOfKey = (key: string): SectionId => (key.startsWith("agents.") || key.startsWith("budgets.") ? "agents" : key.startsWith("alerts.") ? "alerts" : key.startsWith("retention.") || key === "db_size_alert_mb" ? "data" : key === "approval_mode" ? "accounts" : "market")

/** Settings (DECISIONS §19): one draft across sections, applied with a reason; what has a page of its own is linked, not repeated. */
export function SettingsPage() {
  const raw = useParams().section
  const section = isSection(raw) ? raw : null
  const mobile = useIsMobile()
  const q = useSettings()
  const settings = sourced(q.data)
  const label = section ? SECTIONS.find((s) => s.id === section)!.label : null
  useCrumbs(label ? [{ label: "Settings", to: PATH.settings }, { label }] : [{ label: "Settings" }])
  const current = section ?? (mobile ? null : "agents")

  return (
    <DraftProvider settings={settings}>
      <div className="flex min-h-full flex-col gap-6 p-4 md:p-6">
        <PageAlerts />
        {(!mobile || !current) && (
          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
            <p className="text-sm text-muted-foreground">How the fund runs. Every change is checked by the Runtime and kept with your reason.</p>
          </div>
        )}
        {q.data?.source === "unavailable" && <Alert><AlertTitle>Settings are not exposed yet</AlertTitle><AlertDescription>{q.data.note}</AlertDescription></Alert>}
        <PendingRestart />
        {mobile ? (
          current ? (
            <div className="flex flex-col gap-4">
              <Button variant="ghost" size="sm" className="self-start" nativeButton={false} render={<Link to={PATH.settings} />}><ChevronLeftIcon />Settings</Button>
              <h1 className="text-2xl font-semibold tracking-tight">{SECTIONS.find((s) => s.id === current)!.label}</h1>
              <Section id={current} loading={q.isPending} />
            </div>
          ) : <SectionNav current={null} list />
        ) : (
          <div className="grid items-start gap-8 md:grid-cols-[14rem_minmax(0,1fr)]">
            <SectionNav current={current} />
            <div className="flex min-w-0 flex-col gap-6"><Section id={current!} loading={q.isPending} /></div>
          </div>
        )}
        <div className="flex-1" />
        <DraftBar />
        <ReviewDialog />
      </div>
    </DraftProvider>
  )
}

function SectionNav({ current, list }: { current: SectionId | null; list?: boolean }) {
  const { changes, invalid } = useDraft()
  const health = sourced(useRuntimeHealth().data)
  const counts = useMemo(() => {
    const out: Partial<Record<SectionId, number>> = {}
    for (const { item } of [...changes, ...invalid]) out[sectionOfKey(item.key)] = (out[sectionOfKey(item.key)] ?? 0) + 1
    return out
  }, [changes, invalid])
  const unhealthy = !!health && (health.broker.ok === false || health.llm.ok === false || health.jobs.some((j) => j.last_status === "error"))
  return (
    <nav aria-label="Settings sections" className={cn("flex flex-col gap-1", !list && "sticky top-0")}>
      {SECTIONS.map((s) => (
        <Link key={s.id} to={settingsPath(s.id)} aria-current={s.id === current ? "page" : undefined} className={cn("flex items-center gap-3 rounded-lg px-3 text-sm hover:bg-muted", list ? "rounded-none border-b px-1 py-3.5 last:border-b-0" : "py-2", s.id === current && "bg-muted font-medium")}>
          <s.icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col"><span>{s.label}</span>{list && <span className="text-xs text-muted-foreground">{s.summary}</span>}</span>
          {counts[s.id] ? <Badge variant="secondary">{counts[s.id]}</Badge> : null}
          {s.id === "health" && unhealthy && <span className="size-2 rounded-full bg-warning" aria-label="Something needs attention" />}
          {list && <ChevronRightIcon className="size-4 text-muted-foreground" />}
        </Link>
      ))}
      <span className="mt-4 px-3 pb-1 text-xs font-medium text-muted-foreground">Lives on its page</span>
      {ELSEWHERE.map((e) => (
        <Link key={e.label} to={e.to} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground">
          <e.icon className="size-4 shrink-0" /><span className="flex-1">{e.label}</span><span className="text-xs">{e.page}</span>
        </Link>
      ))}
    </nav>
  )
}

function Section({ id, loading }: { id: SectionId; loading: boolean }) {
  if (id === "agents") return <AgentsSection loading={loading} />
  if (id === "accounts") return <AccountsSection />
  if (id === "market") return <KeyedGroups section="market" loading={loading} />
  if (id === "data") return <DataSection loading={loading} />
  if (id === "health") return <HealthSection />
  if (id === "risk") return <RiskGateSection />
  if (id === "alerts") return <AlertsSection />
  return <NotExposed title="Notification settings are not exposed yet" text="Per severity Bell, Bell and phone, or Off, plus quiet hours, are set here once the Runtime exposes them." />
}

const NotExposed = ({ title, text }: { title: string; text: string }) => <Empty className="border py-10"><EmptyHeader><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{text}</EmptyDescription></EmptyHeader></Empty>

/** The settings of one page section, grouped by the Runtime's own section titles. */
function KeyedGroups({ section, loading, filter, labelOf, untitled }: { section: SectionId; loading: boolean; filter?: (i: SettingItem) => boolean; labelOf?: (i: SettingItem) => string; untitled?: boolean }) {
  const { settings } = useDraft()
  if (loading) return <Skeleton className="h-48" />
  if (!settings) return null
  const groups = settings.sections.map((g) => ({ ...g, items: g.items.filter((i) => sectionOfKey(i.key) === section && (!filter || filter(i))) })).filter((g) => g.items.length)
  return <>{groups.map((g) => <SettingsGroup key={g.id} title={untitled ? undefined : g.title} items={g.items} labelOf={labelOf} />)}</>
}

function AgentsSection({ loading }: { loading: boolean }) {
  const { settings } = useDraft()
  const configs = sourced(useAgentConfigs().data) ?? []
  const fromKeys = [...new Set((settings?.sections ?? []).flatMap((s) => s.items).filter((i) => i.key.startsWith("agents.")).map((i) => i.key.split(".")[1]))]
  const agents = configs.length ? configs.map((c) => c.agent) : fromKeys
  const [params] = useSearchParams()
  const [sel, setSel] = useState<string | null>(params.get("agent"))
  const agent = (sel && agents.includes(sel) ? sel : null) ?? agents[0] ?? null
  const cfg = configs.find((c) => c.agent === agent) ?? null
  const name = (a: string) => (a === "ticker_agent" ? "Instrument desks" : resolveActor(a).name)
  return (
    <div className="flex flex-col gap-6">
      <KeyedGroups section="agents" loading={loading} filter={(i) => i.key.startsWith("budgets.")} />
      <div className="grid items-start gap-4 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <div className="flex gap-1 overflow-x-auto lg:flex-col">
          {agents.map((a) => (
            <button key={a} type="button" onClick={() => setSel(a)} className={cn("flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted", a === agent && "bg-muted font-medium")}>
              <AgentAvatar actor={a === "ticker_agent" ? "ticker:ALL" : a} size="sm" /><span className="truncate">{name(a)}</span>
            </button>
          ))}
        </div>
        {agent && (
          <Tabs defaultValue="model" key={agent}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TabsList><TabsTrigger value="model">Model</TabsTrigger><TabsTrigger value="prompt">Prompt</TabsTrigger></TabsList>
              {cfg?.today_cost != null && <span className="text-xs text-muted-foreground tabular-nums">Today ${cfg.today_cost.toFixed(2)}{cfg.daily_budget_usd ? ` of $${cfg.daily_budget_usd.toFixed(2)}` : ""}</span>}
            </div>
            <TabsContent value="model" className="mt-4"><KeyedGroups section="agents" loading={loading} filter={(i) => i.key.startsWith(`agents.${agent}.`)} untitled /></TabsContent>
            <TabsContent value="prompt" className="mt-4"><PromptPanel agent={agent} /></TabsContent>
          </Tabs>
        )}
      </div>
    </div>
  )
}

function PromptPanel({ agent }: { agent: string }) {
  const { client, connection } = useRuntime()
  const refresh = useRefreshCfg()
  const promptQ = usePrompt(agent)
  const historyQ = usePromptHistory(agent)
  const prompt = sourced(promptQ.data)
  const history = sourced(historyQ.data) ?? []
  const [editing, setEditing] = useState(false)
  const [restoring, setRestoring] = useState<number | null>(null)
  if (promptQ.isPending) return <Skeleton className="h-64" />
  if (!prompt) return <NotExposed title="The prompt is not exposed yet" text={promptQ.data?.source === "unavailable" ? promptQ.data.note : "The Runtime did not answer."} />
  const restore = async (version: number, reason: string) => {
    try {
      const r = await restorePrompt(client, { agent, version, reason })
      if (!r.ok) { toast.error("The Runtime refused the restore", { description: r.reasons.join(" · ") }); return }
      toast.success(`Version ${version} is active again`)
      setRestoring(null)
    } catch (e) {
      toast.error(commandFailure(e, "restore_prompt"))
    } finally {
      refresh("prompt", "agents")
    }
  }
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm"><span className="font-medium">Version {prompt.version}</span><span className="text-muted-foreground">{prompt.is_default ? " · default" : ""}{prompt.updated_ts ? ` · ${fmtDateTime(prompt.updated_ts)}` : ""}{prompt.reason ? ` · “${prompt.reason}”` : ""}</span></span>
        <Button size="sm" disabled={!connection.reachable} onClick={() => setEditing(true)}>New version</Button>
      </div>
      <pre className="max-h-96 overflow-auto rounded-xl border bg-muted/40 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap">{prompt.text || "—"}</pre>
      {history.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className="text-sm font-medium">Versions</h3>
          {history.map((h) => (
            <div key={h.version} className="flex items-center gap-3 border-t py-2 text-sm first:border-t-0">
              <span className="w-10 font-medium tabular-nums">v{h.version}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{h.reason || "—"}</span>
              <span className="hidden text-xs text-muted-foreground sm:inline">{resolveActor(h.actor).name} · {fmtAge(parseTs(h.ts))}</span>
              {h.version === prompt.version ? <ToneBadge tone="secondary">Active</ToneBadge> : <Button variant="ghost" size="xs" disabled={!connection.reachable} onClick={() => setRestoring(h.version)}>Restore</Button>}
            </div>
          ))}
        </section>
      )}
      <PromptEditor agent={agent} current={prompt.text} open={editing} onOpenChange={setEditing} />
      <ReasonDialog open={restoring !== null} onOpenChange={(o) => !o && setRestoring(null)} title={`Restore version ${restoring}`} description="It becomes the active prompt from the agent's next task." confirmLabel="Restore" minLength={5} placeholder="Why go back to this version" onSubmit={(r) => restoring !== null && restore(restoring, r)} />
    </div>
  )
}

function PromptEditor({ agent, current, open, onOpenChange }: { agent: string; current: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const { client } = useRuntime()
  const refresh = useRefreshCfg()
  const [text, setText] = useState(current)
  const [reason, setReason] = useState("")
  const [step, setStep] = useState<"edit" | "review">("edit")
  const [diff, setDiff] = useState<DiffLine[] | null>(null)
  const [busy, setBusy] = useState(false)
  // Start from the prompt that is active when the editor opens, not the one it was first mounted with (a save refetches it).
  useEffect(() => { if (open) { setText(current); setStep("edit"); setReason(""); setDiff(null) } }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => { onOpenChange(false); setStep("edit"); setReason(""); setDiff(null) }
  const review = async () => {
    setBusy(true)
    try {
      const r = await updatePrompt(client, { agent, text, reason: reason.trim() || "preview", dry_run: true })
      if (!r.ok) { toast.error("The Runtime refused the prompt", { description: r.reasons.join(" · ") }); return }
      setDiff(r.data?.diff ?? lineDiff(current, text)); setStep("review")
    } catch (e) {
      toast.error(commandFailure(e, "update_prompt"))
    } finally { setBusy(false) }
  }
  const save = async () => {
    setBusy(true)
    try {
      const r = await updatePrompt(client, { agent, text, reason: reason.trim(), dry_run: false })
      if (!r.ok) { toast.error("The Runtime refused the prompt", { description: r.reasons.join(" · ") }); return }
      toast.success(`Prompt saved${r.data?.version ? ` as version ${r.data.version}` : ""}`, { description: "It applies from the agent's next task." })
      close()
    } catch (e) {
      toast.error(commandFailure(e, "update_prompt"))
    } finally { setBusy(false); refresh("prompt", "agents") }
  }
  const changed = text.trim() !== current.trim()
  return (
    <Surface open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())} wide title={`New prompt version · ${resolveActor(agent).name}`} description={step === "edit" ? "Edit the text, then review the difference before saving." : "Lines removed and added against the active version."}
      footer={step === "edit" ? <><Button variant="outline" onClick={close}>Cancel</Button><Button disabled={!changed || reason.trim().length < 5 || busy} onClick={review}>Review</Button></> : <><Button variant="outline" onClick={() => setStep("edit")}>Back to editing</Button><Button disabled={busy} onClick={save}>Save version</Button></>}>
      {step === "edit" ? (
        <div className="flex flex-col gap-4">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={16} className="font-mono text-xs" aria-label="Prompt" />
          <Field><FieldLabel htmlFor="prompt-reason">Reason</FieldLabel><Input id="prompt-reason" value={reason} placeholder="What this version changes and why" onChange={(e) => setReason(e.target.value)} /><FieldDescription>Required, at least 5 characters.</FieldDescription></Field>
        </div>
      ) : (
        <pre className="max-h-[60vh] overflow-auto rounded-xl border font-mono text-xs leading-relaxed">
          {(diff ?? []).map((l, i) => <div key={i} className={cn("px-3 whitespace-pre-wrap", l.op === "add" && "bg-success/10", l.op === "del" && "bg-destructive/10 text-muted-foreground line-through")}>{l.op === "add" ? "+ " : l.op === "del" ? "− " : "  "}{l.text || " "}</div>)}
        </pre>
      )}
    </Surface>
  )
}

/** Accounts (ST5): rendered by the imported AccountsSection from accounts.tsx. */
function DataSection({ loading }: { loading: boolean }) {
  const health = sourced(useRuntimeHealth().data)
  const backupsQ = useBackups()
  const backups = sourced(backupsQ.data) ?? []
  const { client, connection } = useRuntime()
  const refresh = useRefreshCfg()
  const [busy, setBusy] = useState(false)
  const db = health?.db
  const mb = (b: number | null | undefined) => (b == null ? "—" : `${fmtVolume(b / 1_048_576)} MB`)
  const over = db?.size_bytes != null && db.alert_mb != null && db.size_bytes / 1_048_576 > db.alert_mb
  const backup = async () => {
    setBusy(true)
    try {
      const r = await backupDb(client)
      if (r.ok) toast.success("Backup done", { description: r.data.name ?? undefined }); else toast.error("Backup refused", { description: r.reasons.join(" · ") })
    } catch (e) { toast.error(commandFailure(e, "backup_db")) } finally { setBusy(false); refresh("backups", "health") }
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
        <Card size="sm"><CardHeader><CardDescription>Database</CardDescription><CardTitle className="text-xl font-semibold tabular-nums">{mb(db?.size_bytes)}</CardTitle><span className={cn("text-xs", over ? "text-warning" : "text-muted-foreground")}>{db?.alert_mb ? `Alert at ${db.alert_mb} MB` : db?.path_label ?? ""}</span></CardHeader></Card>
        <Card size="sm"><CardHeader><CardDescription>Write-ahead log</CardDescription><CardTitle className="text-xl font-semibold tabular-nums">{mb(db?.wal_bytes)}</CardTitle></CardHeader></Card>
        <Card size="sm"><CardHeader><CardDescription>Last backup</CardDescription><CardTitle className="text-xl font-semibold">{db?.last_backup_ts ? fmtAge(parseTs(db.last_backup_ts)) : "—"}</CardTitle><Button variant="outline" size="xs" className="justify-self-start" disabled={!connection.reachable || busy} onClick={backup}>{busy ? "Backing up…" : "Back up now"}</Button></CardHeader></Card>
      </div>
      <KeyedGroups section="data" loading={loading} />
      {backups.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className="px-3 text-sm font-medium text-muted-foreground">Backups</h3>
          <Table><TableBody>{backups.map((b) => <TableRow key={b.name}><TableCell className="font-mono text-xs">{b.name}</TableCell><TableCell className="text-muted-foreground">{fmtDateTime(b.ts)}</TableCell><TableCell className="text-right tabular-nums">{mb(b.size_bytes)}</TableCell></TableRow>)}</TableBody></Table>
        </section>
      )}
      <ExtractorsSection />
    </div>
  )
}

/** Extractors: per kind, vendor, last fetch, next due, rows and any pause/error. */
function ExtractorsSection() {
  const q = useExtractors()
  const data = sourced(q.data)
  const rows = data?.rows ?? []
  if (q.isPending && !data) return <Skeleton className="h-32" />
  if (!data) return <NotExposed title="Extractors are not exposed yet" text={q.data?.source === "unavailable" ? q.data.note : "The Runtime did not answer."} />
  return (
    <section className="flex flex-col gap-1">
      <h3 className="px-3 text-sm font-medium text-muted-foreground">Extractors</h3>
      {rows.length === 0 ? <p className="px-3 text-sm text-muted-foreground">No extractor data yet.</p> : (
        <Table>
          <TableHeader><TableRow><TableHead>Kind</TableHead><TableHead>Vendor</TableHead><TableHead>Last fetch</TableHead><TableHead>Next due</TableHead><TableHead className="text-right">Rows</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.kind}>
                <TableCell className="font-mono text-xs">{r.kind}</TableCell>
                <TableCell className="text-muted-foreground">{r.vendor || "—"}</TableCell>
                <TableCell className="text-muted-foreground tabular-nums">{r.last_fetch ? fmtAge(parseTs(r.last_fetch)) : "—"}</TableCell>
                <TableCell className="text-muted-foreground tabular-nums">
                  {r.next_due ? fmtUntil(parseTs(r.next_due)) : "—"}
                  {r.missing.length > 0 && (
                    <span className="block text-xs" title={r.missing.join(", ")}>
                      {r.missing.length} of {r.tickers ?? r.missing.length} without data: {r.missing.slice(0, 3).join(", ")}{r.missing.length > 3 ? "…" : ""}
                    </span>
                  )}
                </TableCell>
                <TableCell className="text-right tabular-nums">{r.rows}</TableCell>
                <TableCell>
                  {r.paused_until ? <ToneBadge tone="warning">Paused</ToneBadge> : r.last_error ? <ToneBadge tone="destructive">Error</ToneBadge> : <ToneBadge tone="outline">OK</ToneBadge>}
                  {r.last_error && <span className="ml-2 text-xs text-destructive">{r.last_error}</span>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  )
}

const connectionLabel = (ok: boolean | null) => (ok === null ? "Not checked" : ok ? "Connected" : "Down")

/** Runtime health (ST7): status tiles, jobs, recent errors. */
function HealthSection() {
  const q = useRuntimeHealth()
  const h = sourced(q.data)
  if (q.isPending) return <Skeleton className="h-48" />
  if (!h) return <NotExposed title="Runtime health is not exposed yet" text={q.data?.source === "unavailable" ? q.data.note : "The Runtime did not answer."} />
  const days = h.uptime_s != null ? Math.floor(h.uptime_s / 86400) : null
  const hours = h.uptime_s != null ? Math.floor((h.uptime_s % 86400) / 3600) : null
  const tiles: [string, string, string | null, boolean][] = [
    ["Broker", connectionLabel(h.broker.ok), h.broker.detail, h.broker.ok === false],
    ["Models", connectionLabel(h.llm.ok), h.llm.detail, h.llm.ok === false],
    ["Uptime", days != null ? `${days} d ${hours} h` : "Not available", h.version ? `v${h.version}${h.commit ? ` · ${h.commit}` : ""}` : null, false],
    ["Live connections", h.sse_clients != null ? String(h.sse_clients) : "—", "Open event streams", false],
  ]
  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {tiles.map(([k, v, d, bad]) => <Card key={k} size="sm"><CardHeader><CardDescription>{k}</CardDescription><CardTitle className={cn("text-base font-semibold", bad && "text-destructive")}>{v}</CardTitle>{d && <span className="truncate text-xs text-muted-foreground">{d}</span>}</CardHeader></Card>)}
      </div>
      <section className="flex flex-col gap-1">
        <h3 className="px-3 text-sm font-medium text-muted-foreground">Jobs</h3>
        <Table>
          <TableHeader><TableRow><TableHead>Job</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Last run</TableHead><TableHead className="text-right">Next</TableHead></TableRow></TableHeader>
          <TableBody>
            {h.jobs.map((j) => (
              <TableRow key={j.name}>
                <TableCell><span className="flex flex-col"><span className="font-mono text-xs">{j.name}</span>{j.last_error && <span className="text-xs text-destructive">{j.last_error}</span>}</span></TableCell>
                <TableCell>{j.last_status === "error" ? <ToneBadge tone="destructive">Error</ToneBadge> : j.last_status === "ok" ? <ToneBadge tone="outline">OK</ToneBadge> : <span className="text-xs text-muted-foreground">Not available</span>}</TableCell>
                <TableCell className="text-right text-muted-foreground tabular-nums">{j.last_run_ts ? fmtAge(parseTs(j.last_run_ts)) : "Not available"}</TableCell>
                <TableCell className="text-right text-muted-foreground tabular-nums">{j.next_run_ts ? new Date(parseTs(j.next_run_ts)!).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "Not available"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
      <section className="flex flex-col gap-1">
        <h3 className="px-3 text-sm font-medium text-muted-foreground">Recent errors</h3>
        {h.errors.length === 0 ? <p className="px-3 text-sm text-muted-foreground">No errors recently.</p> : (
          <div className="flex flex-col rounded-xl border">
            {h.errors.map((e, i) => <div key={i} className="flex items-start gap-3 border-t px-4 py-2.5 text-sm first:border-t-0"><span className="w-24 shrink-0 text-xs text-muted-foreground tabular-nums">{fmtDateTime(e.ts)}</span><span className="w-28 shrink-0 font-mono text-xs">{e.source}</span><span className="min-w-0 flex-1">{e.message}</span></div>)}
          </div>
        )}
      </section>
    </div>
  )
}
