import * as React from "react"
import { SearchIcon } from "lucide-react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ds/ui/input-group"
import { NativeSelect, NativeSelectOption } from "@/ds/ui/native-select"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentAvatar } from "@/ds/identity/agent-avatar"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { cn } from "cn"

export type TimelineEvent = {
  id: string
  ts: number
  kind: "order" | "decision" | "analysis" | "version" | "lesson" | "task" | "market" | "alert" | "system"
  title: string
  detail?: string
  actor?: string
  status?: { label: string; tone: Tone }
  /** Orders and fills are highlighted (O5). */
  highlight?: boolean
  /** Still to happen even when its time has passed: a due task that waits for a free slot. */
  planned?: boolean
  /** Who asked for it: Agents, Rules, Schedule, You, Calendar. */
  source?: string
  /** The instrument, as a link rendered by the page. */
  tag?: { label: string; link: React.ReactElement }
  /** A button the page puts at the end of the row. */
  action?: React.ReactNode
}

/** An alert rule in force: it has a condition instead of a time. `link` opens its settings, when it has any. */
export type TimelineRule = { id: string; title: string; condition: string; on: boolean; tickers: string[]; link?: React.ReactElement }

const KIND_LABEL: Record<TimelineEvent["kind"], string> = { order: "Orders", decision: "Decisions", analysis: "Analyses", version: "Versions", lesson: "Lessons", task: "Tasks", market: "Market", alert: "Alerts", system: "System" }
const PAGE = 30

/** A short date and time. */
const when = (ms: number) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
/** The name of the user's time zone. */
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone.replace(/_/g, " ")

/**
 * One list split at Now (O5, O9): the future above (scheduled tasks, market events), then the alert rules, which
 * have a condition and no time, and the past below. Filters by type and source, search.
 */
export function Timeline({ events, rules = [], now = Date.now() }: { events: TimelineEvent[]; rules?: TimelineRule[]; now?: number }) {
  const [kind, setKind] = React.useState<string>("all")
  const [source, setSource] = React.useState("")
  const [q, setQ] = React.useState("")
  const [pastShown, setPastShown] = React.useState(PAGE)
  const kinds = [...new Set(events.map((e) => e.kind))]
  const sources = [...new Set(events.flatMap((e) => (e.source ? [e.source] : [])))].sort()
  /** True when the text matches the search. */
  const has = (text: string) => !q || text.toLowerCase().includes(q.toLowerCase())
  const shown = events.filter((e) => (kind === "all" || e.kind === kind) && (!source || e.source === source) && has(`${e.title} ${e.detail ?? ""} ${e.tag?.label ?? ""}`))
  /** True when the event is still to happen. */
  const isFuture = (e: TimelineEvent) => e.planned ?? e.ts > now
  const future = shown.filter(isFuture).sort((a, b) => a.ts - b.ts)
  const past = shown.filter((e) => !isFuture(e)).sort((a, b) => b.ts - a.ts)
  const armed = (kind === "all" || kind === "alert") && (!source || source === "Rules") ? rules.filter((r) => has(`${r.title} ${r.condition} ${r.tickers.join(" ")}`)) : []
  /** The title of one part of the list. */
  const heading = (text: string) => <span className="text-xs font-medium text-muted-foreground">{text}</span>
  /** One event as a row. */
  const row = (e: TimelineEvent, i: number) => (
    <div key={e.id} className={cn("flex items-start gap-3 py-3", i > 0 && "border-t", e.highlight && "-mx-3 rounded-lg bg-muted/60 px-3")}>
      <span className="w-14 shrink-0 text-xs text-muted-foreground tabular-nums sm:w-24">{when(e.ts)}</span>
      {e.actor ? <AgentAvatar actor={e.actor} size="sm" /> : <span className="hidden size-6 shrink-0 sm:block" />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-medium">{e.title}</span>
        {e.detail && <span className="text-sm text-muted-foreground">{e.detail}</span>}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-3">
        {e.tag && <Badge variant="outline" render={e.tag.link}>{e.tag.label}</Badge>}
        <span className="hidden text-xs text-muted-foreground sm:inline">{KIND_LABEL[e.kind]}</span>
        {e.status && <ToneBadge tone={e.status.tone}>{e.status.label}</ToneBadge>}
        {e.action}
      </span>
    </div>
  )
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup value={[kind]} onValueChange={(v) => v[0] && setKind(v[0])} variant="outline" size="sm" className="flex-wrap" aria-label="Type">
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          {kinds.map((k) => <ToggleGroupItem key={k} value={k}>{KIND_LABEL[k]}</ToggleGroupItem>)}
        </ToggleGroup>
        {sources.length > 0 && (
          <NativeSelect size="sm" value={source} aria-label="Asked by" onChange={(e) => setSource(e.target.value)}>
            <NativeSelectOption value="">From anyone</NativeSelectOption>
            {sources.map((s) => <NativeSelectOption key={s} value={s}>{s}</NativeSelectOption>)}
          </NativeSelect>
        )}
        <InputGroup className="max-w-xs"><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput value={q} placeholder="Search the timeline" onChange={(e) => setQ(e.target.value)} /></InputGroup>
      </div>
      {shown.length === 0 && armed.length === 0 && <Empty className="py-8"><EmptyHeader><EmptyTitle>Nothing here yet</EmptyTitle><EmptyDescription>Decisions, orders, analyses and scheduled tasks appear as they happen.</EmptyDescription></EmptyHeader></Empty>}
      {future.length > 0 && <div className="flex flex-col">{heading("Next")}{future.map(row)}</div>}
      {armed.length > 0 && (
        <div className="flex flex-col">
          {heading("Watching · no time, they fire when the condition is met")}
          {armed.map((r, i) => (
            <div key={r.id} className={cn("flex items-start gap-3 py-3", i > 0 && "border-t")}>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-sm font-medium">{r.title}</span>
                <span className="text-sm text-muted-foreground">{r.condition}</span>
                {r.tickers.length > 0 && <span className="text-xs text-muted-foreground">On {r.tickers.join(", ")}</span>}
              </span>
              <ToneBadge tone={r.on ? "outline" : "muted"}>{r.on ? "On" : "Off"}</ToneBadge>
              {r.link && <Button variant="ghost" size="xs" nativeButton={false} render={r.link}>Edit rule</Button>}
            </div>
          ))}
        </div>
      )}
      {(shown.length > 0 || armed.length > 0) && <div className="flex items-center gap-2 text-xs font-medium"><span className="h-px flex-1 bg-foreground" />Now · {zone()} time<span className="h-px flex-1 bg-foreground" /></div>}
      {past.length > 0 && <div className="flex flex-col">{past.slice(0, pastShown).map(row)}</div>}
      {past.length > pastShown && <Button variant="ghost" size="sm" className="self-center" onClick={() => setPastShown((n) => n + PAGE)}>Show older</Button>}
    </div>
  )
}
