/** Settings → Data and storage: database, backups, retention and extractors. */
import { Button } from "@/ds/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Skeleton } from "@/ds/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { ToneBadge } from "@/ds/identity/status-badge"
import { MissingReads, NotLoaded } from "@/app/data/not-loaded"
import { SectionSettings } from "@/app/settings/setting-row"
import { fmtAge, fmtDateTime, fmtUntil, fmtVolume, parseTs } from "@/lib/format"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { cn } from "cn"

/** Database size, backups, retention settings and the data extractors. */
export function DataSection() {
  const healthQ = useRead("runtime_health", {}, { every: 30 })
  const health = healthQ.data
  const backupsQ = useRead("backups")
  const backups = backupsQ.data ?? []
  const { connection } = useRuntime()
  const backup = useCommand("backup_db", { success: "Backup done" })
  const db = health?.db
  /** Bytes as megabytes. */
  const mb = (b: number | null | undefined) => (b == null ? "—" : `${fmtVolume(b / 1_048_576)} MB`)
  const over = db?.size_bytes != null && db.alert_mb != null && db.size_bytes / 1_048_576 > db.alert_mb
  return (
    <div className="flex flex-col gap-6">
      <MissingReads reads={{ "database size": healthQ, backups: backupsQ }} />
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
        <Card size="sm"><CardHeader><CardDescription>Database</CardDescription><CardTitle className="text-xl font-semibold tabular-nums">{mb(db?.size_bytes)}</CardTitle><span className={cn("text-xs", over ? "text-warning" : "text-muted-foreground")}>{db?.alert_mb ? `Alert at ${db.alert_mb} MB` : db?.path_label ?? ""}</span></CardHeader></Card>
        <Card size="sm"><CardHeader><CardDescription>Write-ahead log</CardDescription><CardTitle className="text-xl font-semibold tabular-nums">{mb(db?.wal_bytes)}</CardTitle></CardHeader></Card>
        <Card size="sm"><CardHeader><CardDescription>Last backup</CardDescription><CardTitle className="text-xl font-semibold">{db?.last_backup_ts ? fmtAge(parseTs(db.last_backup_ts)) : "—"}</CardTitle><Button variant="outline" size="xs" className="justify-self-start" disabled={!connection.reachable || backup.isPending} onClick={() => backup.mutate({})}>{backup.isPending ? "Backing up…" : "Back up now"}</Button></CardHeader></Card>
      </div>
      <SectionSettings section="data" />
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
  const q = useRead("extractors")
  const rows = q.data
  if (q.isPending) return <Skeleton className="h-32" />
  if (!rows) return <NotLoaded what="The extractors" query={q} className="border py-10" />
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
