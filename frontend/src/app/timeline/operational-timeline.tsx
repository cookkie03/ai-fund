import { Button } from "@/ds/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Skeleton } from "@/ds/ui/skeleton"
import { Timeline } from "@/ds/blocks/timeline"
import { ToneBadge } from "@/ds/identity/status-badge"
import { useTimeline } from "@/features/timeline/hooks"
import { sourced, unavailableNote } from "@/app/data/read"
import { timelineView } from "@/app/timeline/events"
import { useNow } from "@/lib/runtime/provider"
import { fmtWhen } from "@/lib/format"
import { cn } from "cn"

/** Why there is no timeline to show: a failed read is never drawn as an empty queue. */
function NotLoaded({ note, onRetry }: { note: string | null; onRetry: () => void }) {
  return (
    <Empty className="border py-8">
      <EmptyHeader><EmptyTitle>The timeline could not be loaded</EmptyTitle><EmptyDescription>{note ?? "The Runtime did not answer this read."}</EmptyDescription></EmptyHeader>
      <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>
    </Empty>
  )
}

/** Agents › Queue: every planned task, the alert rules in force and what already happened, for the whole office (AG4, O5). */
export function OperationalTimeline() {
  const q = useTimeline()
  const now = useNow(30_000)
  const read = sourced(q.data)
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-medium">Timeline</h2>
      {q.isPending ? <Skeleton className="h-64" /> : read ? <Timeline {...timelineView(read, now)} now={now} /> : <NotLoaded note={unavailableNote(q.data)} onRetry={() => void q.refetch()} />}
    </section>
  )
}

/** The queue and the delivered tasks of one core agent, for its Activity tab. */
export function AgentTasks({ agent }: { agent: string }) {
  const q = useTimeline({ agent })
  const now = useNow(30_000)
  const read = sourced(q.data)
  if (q.isPending) return <Skeleton className="h-32" />
  if (!read) return <NotLoaded note={unavailableNote(q.data)} onRetry={() => void q.refetch()} />
  const tasks = timelineView(read, now).events.filter((e) => e.kind === "task" || e.kind === "alert").slice(0, 12)
  if (tasks.length === 0) return <p className="text-sm text-muted-foreground">No tasks yet.</p>
  return (
    <div className="flex flex-col">
      {tasks.map((t, i) => (
        <div key={t.id} className={cn("flex items-center gap-3 py-2.5", i > 0 && "border-t")}>
          <span className="w-24 shrink-0 text-xs text-muted-foreground tabular-nums">{fmtWhen(t.ts)}</span>
          <span className="min-w-0 flex-1 truncate text-sm" title={t.title}>{t.title}</span>
          {t.status && <ToneBadge tone={t.status.tone}>{t.status.label}</ToneBadge>}
        </div>
      ))}
    </div>
  )
}
