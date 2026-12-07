import * as React from "react"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ds/ui/input-group"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentAvatar } from "@/ds/identity/agent-avatar"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { SearchIcon } from "lucide-react"
import { cn } from "cn"

export type TimelineEvent = {
  id: string
  ts: number
  kind: "order" | "decision" | "analysis" | "version" | "lesson" | "task" | "market" | "alert"
  title: string
  detail?: string
  actor?: string
  status?: { label: string; tone: Tone }
  /** Orders and fills are highlighted (O5). */
  highlight?: boolean
}

const KIND_LABEL: Record<TimelineEvent["kind"], string> = { order: "Orders", decision: "Decisions", analysis: "Analyses", version: "Versions", lesson: "Lessons", task: "Tasks", market: "Market", alert: "Alerts" }

const when = (ms: number) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

/** One list split at Now (O5, O9): the future above (scheduled tasks, market events), the past below; filters by type, search. */
export function Timeline({ events, now = Date.now() }: { events: TimelineEvent[]; now?: number }) {
  const [kind, setKind] = React.useState<string>("all")
  const [q, setQ] = React.useState("")
  const kinds = [...new Set(events.map((e) => e.kind))]
  const shown = events.filter((e) => (kind === "all" || e.kind === kind) && (!q || `${e.title} ${e.detail ?? ""}`.toLowerCase().includes(q.toLowerCase())))
  const future = shown.filter((e) => e.ts > now).sort((a, b) => a.ts - b.ts)
  const past = shown.filter((e) => e.ts <= now).sort((a, b) => b.ts - a.ts)
  const row = (e: TimelineEvent, i: number) => (
    <div key={e.id} className={cn("flex items-start gap-3 py-3", i > 0 && "border-t", e.highlight && "-mx-3 rounded-lg bg-muted/60 px-3")}>
      <span className="w-24 shrink-0 text-xs text-muted-foreground tabular-nums">{when(e.ts)}</span>
      {e.actor ? <AgentAvatar actor={e.actor} size="sm" /> : <span className="size-6 shrink-0" />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-medium">{e.title}</span>
        {e.detail && <span className="text-sm text-muted-foreground">{e.detail}</span>}
      </span>
      <span className="text-xs text-muted-foreground">{KIND_LABEL[e.kind]}</span>
      {e.status && <ToneBadge tone={e.status.tone}>{e.status.label}</ToneBadge>}
    </div>
  )
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup value={[kind]} onValueChange={(v) => v[0] && setKind(v[0])} variant="outline" size="sm">
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          {kinds.map((k) => <ToggleGroupItem key={k} value={k}>{KIND_LABEL[k]}</ToggleGroupItem>)}
        </ToggleGroup>
        <InputGroup className="max-w-xs"><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput value={q} placeholder="Search the timeline" onChange={(e) => setQ(e.target.value)} /></InputGroup>
      </div>
      {shown.length === 0 && <Empty className="py-8"><EmptyHeader><EmptyTitle>Nothing here yet</EmptyTitle><EmptyDescription>Decisions, orders, analyses and scheduled tasks appear as they happen.</EmptyDescription></EmptyHeader></Empty>}
      {future.length > 0 && <div className="flex flex-col"><span className="text-xs font-medium text-muted-foreground">Next</span>{future.map(row)}</div>}
      {shown.length > 0 && <div className="flex items-center gap-2 text-xs font-medium"><span className="h-px flex-1 bg-foreground" />Now<span className="h-px flex-1 bg-foreground" /></div>}
      {past.length > 0 && <div className="flex flex-col">{past.map(row)}</div>}
    </div>
  )
}
