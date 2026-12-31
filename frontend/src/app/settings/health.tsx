/** Settings → Runtime health: connections, jobs and recent errors. */
import { Card, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { ToneBadge } from "@/ds/identity/status-badge"
import { NotLoaded } from "@/app/data/not-loaded"
import { fmtAge, fmtDateTime, parseTs } from "@/lib/format"
import { useRead } from "@/lib/runtime/hooks"
import { cn } from "cn"

/** Whether a connection works, in words. */
const connectionLabel = (ok: boolean | null) => (ok === null ? "Not checked" : ok ? "Connected" : "Down")

/** Runtime health (ST7): status tiles, jobs, recent errors. */
export function HealthSection() {
  const q = useRead("runtime_health", {}, { every: 30 })
  const h = q.data
  if (q.isPending) return <Skeleton className="h-48" />
  if (!h) return <NotLoaded what="The Runtime health" query={q} className="border py-10" />
  const days = h.uptime_s != null ? Math.floor(h.uptime_s / 86400) : null
  const hours = h.uptime_s != null ? Math.floor((h.uptime_s % 86400) / 3600) : null
  const tiles: [string, string, string | null, boolean][] = [
    ["Broker", connectionLabel(h.broker.ok), h.broker.detail, h.broker.ok === false],
    ["Models", connectionLabel(h.llm.ok), h.llm.detail, h.llm.ok === false],
    ["Uptime", days != null ? `${days} d ${hours} h` : "Not available", h.version ? `v${h.version}${h.commit ? ` · ${h.commit}` : ""}` : null, false],
  ]
  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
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
