"use client"

import { useState } from "react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Separator } from "@/ds/ui/separator"
import { Switch } from "@/ds/ui/switch"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { ReasonDialog } from "@/ds/blocks/reason-dialog"
import { resolveActor } from "@/ds/identity/agent-avatar"
import { fmtAge, parseTs, toNum } from "@/lib/format"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { cn } from "cn"

type Threshold = ReadAnswer<"risk_gate_rules">["rules"][number]["thresholds"][number]

/** What was changed and not saved yet: switches by rule key, typed text by threshold key. */
type Edits = { switches: Record<string, boolean>; texts: Record<string, string> }
const NO_EDITS: Edits = { switches: {}, texts: {} }

/** A 0–1 fraction as a plain percent number for display and editing: 0.05 → "5". */
function fractionAsPercent(v: unknown): string {
  const n = toNum(v)
  return n === null ? "—" : String(Number((n * 100).toFixed(4)))
}

/** The saved value of a threshold as its field shows it. */
function displayText(t: Threshold): string {
  if (t.unit === "fraction") return fractionAsPercent(t.value)
  if (t.unit === "count" || t.unit === "days") return String(Math.round(t.value))
  return String(t.value)
}

/** The number a field means, or why it means none. Accepts "5", "5%", "+5.0 %" and a decimal comma. */
function parseText(t: Threshold, text: string): { value: number; error: string | null } {
  const n = toNum(text.replace(/[%+\s]/g, "").replace(",", "."))
  if (n === null || text.trim() === "") return { value: 0, error: "Enter a number" }
  if (t.unit === "fraction") return { value: n / 100, error: null }
  if ((t.unit === "count" || t.unit === "days") && !Number.isInteger(n)) return { value: n, error: "Enter a whole number" }
  return { value: n, error: null }
}

/** A threshold with the text of its field, the number it means and what is wrong with it. */
function fieldState(t: Threshold, typed: string | undefined) {
  const text = typed ?? displayText(t)
  const { value, error } = typed === undefined ? { value: t.value, error: null } : parseText(t, typed)
  const outOfBounds = !error && (value < t.min - 1e-9 || value > t.max + 1e-9)
  return { text, value, error, outOfBounds }
}

/** Settings › Risk gate: every rule with its switch and thresholds, and the history of the changes. */
export function RiskGateSection() {
  const { connection } = useRuntime()
  const q = useRead("risk_gate_rules", {}, { every: 120 })
  const historyQ = useRead("risk_limits_history", { limit: 50 }, { every: 300 })
  const update = useCommand("update_risk_limits", { success: "Risk gate updated: it applies to the next order evaluation" })
  const [edits, setEdits] = useState<Edits>(NO_EDITS)
  const [reasonOpen, setReasonOpen] = useState(false)
  const rules = q.data?.rules ?? []

  // Only what differs from the saved values is sent.
  const changes: Record<string, number | boolean> = {}
  let invalid = false
  for (const rule of rules) {
    const on = edits.switches[rule.key]
    if (on !== undefined && on !== rule.enabled) changes[rule.key] = on
    for (const t of rule.thresholds) {
      const field = fieldState(t, edits.texts[t.key])
      if (field.error || field.outOfBounds) invalid = true
      else if (field.value !== t.value) changes[t.key] = field.value
    }
  }
  const changed = Object.keys(changes).length

  /** Sends the changes with the reason, then shows the saved values again. */
  const save = (reason: string) => {
    setReasonOpen(false)
    update.mutate({ limits: changes, reason: reason.trim(), confirm: true }, { onSuccess: () => setEdits(NO_EDITS) })
  }

  if (q.isPending) return <div className="flex h-64 items-center justify-center"><span className="text-muted-foreground">Loading risk gate…</span></div>
  if (readFailed(q)) return <NotLoaded what="The risk gate" query={q} className="border py-10" />

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold tracking-tight">Risk gate</h2>
        <p className="text-sm text-muted-foreground">
          Turn each rule on or off and change its thresholds. Every change is versioned with your
          reason and applies to the next order evaluation. System halt is the emergency stop: always
          on, it cannot be switched off.
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {rules.map((rule) => {
          const on = edits.switches[rule.key] ?? rule.enabled
          return (
            <Card key={rule.key} className="flex flex-col h-full">
              <CardHeader className="flex flex-row items-center justify-between py-4">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <CardTitle className="text-base font-semibold">{rule.label}</CardTitle>
                  <CardDescription className="text-xs">{rule.description}</CardDescription>
                </div>
                <Switch
                  checked={rule.locked ? true : on}
                  onCheckedChange={rule.locked ? undefined : (v) => setEdits((e) => ({ ...e, switches: { ...e.switches, [rule.key]: v } }))}
                  disabled={rule.locked || !connection.reachable}
                  aria-label={rule.label}
                />
                {rule.locked && <Badge variant="outline" className="ml-2">Locked</Badge>}
              </CardHeader>
              <CardContent className="flex flex-col gap-3 px-4 pb-4">
                {rule.thresholds.length === 0 && <p className="text-xs text-muted-foreground">No thresholds.</p>}
                {rule.thresholds.map((t) => {
                  const field = fieldState(t, edits.texts[t.key])
                  const bad = field.outOfBounds || !!field.error
                  return (
                    <Field key={t.key} className="gap-1.5">
                      <FieldLabel htmlFor={`risk-${rule.key}-${t.key}`} className="text-sm">{t.key}</FieldLabel>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <Input
                          id={`risk-${rule.key}-${t.key}`}
                          type="text"
                          inputMode="decimal"
                          spellCheck={false}
                          value={field.text}
                          disabled={rule.locked || !connection.reachable}
                          aria-invalid={bad}
                          onChange={(e) => setEdits((current) => ({ ...current, texts: { ...current.texts, [t.key]: e.target.value } }))}
                          className={cn("text-right tabular-nums", bad ? "ring-1 ring-destructive" : "")}
                        />
                        {t.unit === "fraction" && <span className="text-right text-xs text-muted-foreground">percent of equity</span>}
                        <FieldDescription className="text-xs">
                          {t.unit === "fraction"
                            ? `Min ${fractionAsPercent(t.min)}% · Max ${fractionAsPercent(t.max)}% · step ${fractionAsPercent(t.step)}%`
                            : `Min ${t.min} · Max ${t.max} · step ${t.step} (${t.unit})`}
                          {field.outOfBounds && <span className="text-destructive"> out of bounds</span>}
                          {field.error && <span className="text-destructive ml-2">{field.error}</span>}
                        </FieldDescription>
                      </span>
                    </Field>
                  )
                })}
              </CardContent>
            </Card>
          )
        })}
      </div>

      <div className="flex items-center gap-3">
        <Button
          disabled={changed === 0 || invalid || !connection.reachable || update.isPending}
          onClick={() => setReasonOpen(true)}
        >
          {update.isPending ? "Saving…" : "Save changes"}
        </Button>
        <span className="text-xs text-muted-foreground">
          {changed} change{changed !== 1 ? "s" : ""} not saved
        </span>
      </div>

      <Separator />
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium text-muted-foreground">Version history</h3>
        <div className="flex flex-col gap-1">
          {historyQ.data?.map((h) => (
            <div key={h.version} className="flex items-start gap-3 border-t py-3 text-sm first:border-t-0">
              <span className="w-10 shrink-0 font-medium tabular-nums">v{h.version}</span>
              <div className="min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium">{resolveActor(h.actor).name}</span>
                <span className="text-xs text-muted-foreground">{fmtAge(parseTs(h.ts))} · “{h.reason}”</span>
                <div className="flex flex-col gap-0.5">
                  {Object.entries(h.after).map(([k, v]) => (
                    <div key={k} className="text-xs text-muted-foreground">
                      {k} {fmtChange(k, Object.entries(h.before).find(([name]) => name === k)?.[1], v)}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ))}
          {readFailed(historyQ) && <NotLoaded what="The history" query={historyQ} />}
          {historyQ.data?.length === 0 && <p className="text-xs text-muted-foreground">No changes yet.</p>}
        </div>
      </div>

      <ReasonDialog
        open={reasonOpen}
        onOpenChange={setReasonOpen}
        title="Save risk gate"
        description="Every change is recorded with who, when and why. It applies to the next order evaluation."
        confirmLabel="Save"
        minLength={3}
        onSubmit={(reason) => save(reason)}
      />
    </div>
  )
}

/** "before → after" of one limit, in percent for a fraction. */
function fmtChange(key: string, before: unknown, after: unknown): string {
  const b = toNum(before)
  const a = toNum(after)
  if (b !== null && a !== null) {
    if (key.endsWith("_fraction")) return `${fractionAsPercent(b)}% → ${fractionAsPercent(a)}%`
    return `${b} → ${a}`
  }
  return `${before} → ${after}`
}
