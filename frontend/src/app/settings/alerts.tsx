"use client"

import { useState } from "react"
import { ClockIcon, MailIcon, SirenIcon } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/ds/ui/card"
import { FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Separator } from "@/ds/ui/separator"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Badge } from "@/ds/ui/badge"
import { Switch } from "@/ds/ui/switch"
import { sourced } from "@/app/data/read"
import { commandFailure, updateSettings } from "@/features/settings/api"
import { useAlerts, useSettings } from "@/features/settings/hooks"
import type { Alert as AlertRow, SettingItem, SettingValue } from "@/features/settings/types"
import { fmtDateTime, parseTs } from "@/lib/format"
import { useRuntime } from "@/lib/runtime/provider"

const ALERT_KINDS: {
  key: "price" | "earnings" | "calendar"
  label: string
  description: string
  icon: typeof SirenIcon
  enabledKey: string
  fields: { key: string; label: string; unit?: string }[]
}[] = [
  {
    key: "price",
    label: "Price alerts",
    description: "Evaluated at every bar close, during market hours, for held positions and watchlist.",
    icon: SirenIcon,
    enabledKey: "alerts.price.enabled",
    fields: [
      { key: "alerts.price.atr_k", label: "Move since previous close", unit: "×ATR(14)" },
      { key: "alerts.price.volume_multiplier", label: "Volume vs same-time average", unit: "×" },
      { key: "alerts.price.volume_sessions", label: "Volume sessions", unit: "sessions" },
      { key: "alerts.price.level_distance_d", label: "Level distance (SL/TP/thesis)", unit: "×ATR" },
      { key: "alerts.price.gap_g", label: "Opening gap", unit: "×ATR" },
      { key: "alerts.price.cooldown_hours", label: "Cooldown", unit: "hours" },
    ],
  },
  {
    key: "earnings",
    label: "Earnings alerts",
    description: "One alert per held position whose next earnings is within the window.",
    icon: MailIcon,
    enabledKey: "alerts.earnings.enabled",
    fields: [{ key: "alerts.earnings.window_days", label: "Window", unit: "trading days" }],
  },
  {
    key: "calendar",
    label: "Macro calendar alerts",
    description: "One alert per matching econ calendar event, scheduled before it fires.",
    icon: ClockIcon,
    enabledKey: "alerts.calendar.enabled",
    fields: [
      { key: "alerts.calendar.countries", label: "Countries" },
      { key: "alerts.calendar.importance_min", label: "Minimum importance" },
      { key: "alerts.calendar.keywords", label: "Keyword allowlist" },
      { key: "alerts.calendar.lead_minutes", label: "Lead time", unit: "minutes" },
    ],
  },
]

function itemOf(settings: { sections: { items: SettingItem[] }[] } | null, key: string): SettingItem | null {
  if (!settings) return null
  for (const s of settings.sections) {
    const i = s.items.find((x) => x.key === key)
    if (i) return i
  }
  return null
}

function isEnabled(settings: { sections: { items: SettingItem[] }[] } | null, key: string): boolean {
  const item = itemOf(settings, key)
  return item ? item.value === true || item.value === "true" : false
}

export function AlertsSection() {
  const q = useSettings()
  const settings = sourced(q.data)
  const alertsQ = useAlerts()
  const alerts: AlertRow[] = sourced(alertsQ.data) ?? []
  const { client, connection } = useRuntime()
  const [busy, setBusy] = useState(false)

  if (q.isPending || alertsQ.isPending) return <div className="h-64" />
  if (!settings) return null

  const save = async () => {
    const changes: Record<string, SettingValue> = {}
    for (const kind of ALERT_KINDS) {
      const enabledInput = document.getElementById(`enabled-${kind.key}`) as HTMLInputElement | null
      changes[kind.enabledKey] = enabledInput ? enabledInput.checked : isEnabled(settings, kind.enabledKey)
      for (const f of kind.fields) {
        const input = document.getElementById(`set-${f.key}`) as HTMLInputElement | null
        const value = input ? input.value.trim() : String(itemOf(settings, f.key)?.value ?? "")
        if (value === "") continue
        const n = Number(value.replace(/,/g, ""))
        if (!value || Number.isNaN(n)) {
          toast.error(`${f.label}: enter a number`)
          return
        }
        changes[f.key] = n
      }
    }
    setBusy(true)
    try {
      const r = await updateSettings(client, {
        changes,
        reason: "Updated alert rules",
        confirm: false,
        dry_run: false,
      })
      if (!r.ok) { toast.error("Alert rules not saved", { description: r.reasons.join(" · ") }); return }
      toast.success("Alert rules saved")
    } catch (e) {
      toast.error(commandFailure(e, "update_settings"))
    } finally {
      setBusy(false)
    }
  }

  const kindCard = (kind: (typeof ALERT_KINDS)[number]) => {
    const on = isEnabled(settings, kind.enabledKey)
    return (
      <Card key={kind.key}>
        <CardHeader className="flex flex-row items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2">
            <kind.icon className="size-4" />
            <div>
              <CardTitle className="text-sm">{kind.label}</CardTitle>
              <p className="text-xs text-muted-foreground">{kind.description}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Switch id={`enabled-${kind.key}`} defaultChecked={on} disabled={!connection.reachable} aria-label={`Enable ${kind.label}`} />
          </div>
        </CardHeader>
        <CardContent className="p-3 space-y-2">
          {kind.fields.map((f) => {
            const item = itemOf(settings, f.key)
            const value = item?.value ?? ""
            return (
              <div key={f.key} className="flex items-center gap-2">
                <FieldLabel className="text-sm w-48">{f.label}</FieldLabel>
                <Input
                  id={`set-${f.key}`}
                  defaultValue={String(value)}
                  disabled={!connection.reachable || !on}
                  className="w-32 text-sm"
                />
                {f.unit && <span className="text-xs text-muted-foreground">{f.unit}</span>}
              </div>
            )
          })}
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col sm:flex-row sm:items-start gap-4">
        {ALERT_KINDS.map(kindCard)}
      </div>
      <Separator />
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <SirenIcon className="size-4" />
          <h2 className="text-sm font-semibold">Last automatic alerts</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          Last 20 scheduled tasks raised by the automatic alert jobs (price, earnings, macro calendar).
        </p>
        {alertsQ.data?.source === "unavailable" ? (
          <Alert variant="destructive">
            <AlertTitle>Alerts not exposed yet</AlertTitle>
            <AlertDescription>{alertsQ.data.note}</AlertDescription>
          </Alert>
        ) : (
          <>
            {alerts.length === 0 ? (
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
                      <TableCell className="text-xs text-muted-foreground tabular-nums">{fmtDateTime(parseTs(a.when)) ?? a.when}</TableCell>
                      <TableCell className="text-xs font-mono">{a.source.replace("alert_", "")}</TableCell>
                      <TableCell className="text-xs font-medium">{a.ticker || "—"}</TableCell>
                      <TableCell className="text-xs truncate max-w-[34rem]">{a.reason}</TableCell>
                      <TableCell className="text-xs"><Badge variant={a.status === "delivered" ? "outline" : "secondary"}>{a.status}</Badge></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </div>
      <div className="mt-4">
        <Button disabled={!connection.reachable || busy} onClick={save} className="w-full md:w-auto">
          {busy ? "Saving…" : "Save alert rules"}
        </Button>
      </div>
    </div>
  )
}
