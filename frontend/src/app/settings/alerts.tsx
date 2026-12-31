/** Settings → Alert rules: one card per kind of alert, and the last alerts raised. */
import { useState } from "react"
import { BellIcon, ClockIcon, MailIcon, SirenIcon, TrendingDownIcon } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/ds/ui/card"
import { FieldLabel } from "@/ds/ui/field"
import { Separator } from "@/ds/ui/separator"
import { Skeleton } from "@/ds/ui/skeleton"
import { Switch } from "@/ds/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { Control, helpOf } from "@/app/settings/setting-row"
import { fmtValue, parseDraft, toText, type SettingItem } from "@/features/settings/values"
import { fmtDateTime, parseTs } from "@/lib/format"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"

/** The cards the page knows; `id` is the second part of the key, as in "alerts.price.atr_k". */
const KINDS = [
  { id: "price", label: "Price alerts", description: "Evaluated at every bar close, during market hours, for held positions and watchlist.", icon: SirenIcon },
  { id: "earnings", label: "Earnings alerts", description: "One alert per held position whose next earnings is within the window.", icon: MailIcon },
  { id: "calendar", label: "Macro calendar alerts", description: "One alert per matching econ calendar event, scheduled before it fires.", icon: ClockIcon },
  { id: "market_shock", label: "Market shock alerts", description: "Wakes the Market Analyst when a watched ticker moves sharply.", icon: TrendingDownIcon },
]

/** The kind of alert a setting belongs to; "other" when the page has no card for it. */
const kindOf = (item: SettingItem) => KINDS.find((k) => k.id === item.key.split(".")[1])?.id ?? "other"

/** The alert settings as cards, saved together with their own button, and the alerts raised lately. */
export function AlertsSection() {
  const q = useRead("settings", {}, { every: 120 })
  const tasks = useRead("scheduled_tasks", { limit: 20 })
  const { connection } = useRuntime()
  const save = useCommand("update_settings", { success: "Alert rules saved" })
  // Only what the user changed, as typed.
  const [draft, setDraft] = useState<Record<string, string>>({})

  if (q.isPending) return <Skeleton className="h-64" />
  if (!q.data) return <NotLoaded what="The alert rules" query={q} className="border py-10" />
  const items = q.data.sections.find((s) => s.id === "alerts")?.items ?? []
  const alerts = (tasks.data ?? []).filter((t) => t.source.startsWith("alert_"))

  /** Remembers what was typed for one setting. */
  const change = (key: string, text: string) => setDraft((d) => ({ ...d, [key]: text }))

  /** Checks what was typed and saves it; the program checks it again. */
  const submit = () => {
    const changes: Record<string, unknown> = {}
    for (const [key, text] of Object.entries(draft)) {
      const item = items.find((i) => i.key === key)
      if (!item) continue
      const parsed = parseDraft(item, text)
      if (parsed.error) return toast.error(item.label, { description: parsed.error })
      changes[key] = parsed.value
    }
    save.mutate({ changes, reason: "Updated alert rules" }, { onSuccess: () => setDraft({}) })
  }

  /** The card of one kind of alert: its switch and its values. */
  const kindCard = (kind: { id: string; label: string; description: string; icon: typeof SirenIcon }) => {
    const own = items.filter((i) => kindOf(i) === kind.id)
    if (!own.length) return null
    const toggle = own.find((i) => i.key.endsWith(".enabled"))
    // A switch is 1 once saved and true in the defaults.
    const on = !toggle || ["1", "true"].includes(draft[toggle.key] ?? toText(toggle.value))
    return (
      <Card key={kind.id}>
        <CardHeader className="flex flex-row items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2">
            <kind.icon className="size-4" />
            <div>
              <CardTitle className="text-sm">{kind.label}</CardTitle>
              <p className="text-xs text-muted-foreground">{kind.description}</p>
            </div>
          </div>
          {toggle && <Switch checked={on} onCheckedChange={(v) => change(toggle.key, v ? "1" : "0")} disabled={!connection.reachable} aria-label={`Enable ${kind.label}`} />}
        </CardHeader>
        <CardContent className="p-3 space-y-2">
          {own.filter((i) => i !== toggle).map((item) => {
            const text = draft[item.key] ?? toText(item.value)
            const error = parseDraft(item, text).error
            const pending = q.data?.pending_restart.includes(item.key)
            return (
              <div key={item.key} className="flex items-start gap-2">
                <FieldLabel htmlFor={`set-${item.key}`} className="w-40 shrink-0 text-sm" title={helpOf(item)}>{item.label}</FieldLabel>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <Control item={item} text={text} onText={(v) => change(item.key, v)} invalid={!!error} disabled={!connection.reachable || !on} />
                  {error && <span className="text-xs text-destructive">{error}</span>}
                  {pending && <span className="text-xs text-warning">In use until the restart: {fmtValue(item, item.running)}</span>}
                </div>
              </div>
            )
          })}
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="grid items-start gap-4 md:grid-cols-2">
        {[...KINDS, { id: "other", label: "Other alerts", description: "Further alert settings.", icon: BellIcon }].map(kindCard)}
      </div>
      <Separator />
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <SirenIcon className="size-4" />
          <h2 className="text-sm font-semibold">Last automatic alerts</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          Alerts raised by the automatic jobs (price, earnings, macro calendar) among the last 20 scheduled tasks.
        </p>
        {tasks.isPending ? <Skeleton className="h-24" /> : readFailed(tasks) ? (
          <NotLoaded what="The automatic alerts" query={tasks} />
        ) : alerts.length === 0 ? (
          <p className="text-xs text-muted-foreground">No automatic alerts yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-20">When</TableHead>
                <TableHead className="w-16">Source</TableHead>
                <TableHead className="w-16">Ticker</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead className="w-16">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {alerts.map((a) => (
                <TableRow key={a.id}>
                  <TableCell className="text-xs text-muted-foreground tabular-nums">{fmtDateTime(parseTs(a.when_ts))}</TableCell>
                  <TableCell className="text-xs font-mono">{a.source.replace("alert_", "")}</TableCell>
                  <TableCell className="text-xs font-medium">{a.chat || "—"}</TableCell>
                  <TableCell className="text-xs truncate max-w-[34rem]">{a.reason}</TableCell>
                  <TableCell className="text-xs"><Badge variant={a.status === "delivered" ? "outline" : "secondary"}>{a.status}</Badge></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-4">
        <Button disabled={!connection.reachable || save.isPending || Object.keys(draft).length === 0} onClick={submit} className="w-full md:w-auto">
          {save.isPending ? "Saving…" : "Save alert rules"}
        </Button>
      </div>
    </div>
  )
}
