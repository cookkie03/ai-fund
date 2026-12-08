"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Separator } from "@/ds/ui/separator"
import { Switch } from "@/ds/ui/switch"
import { sourced } from "@/app/data/read"
import { useRiskGateHistory, useRiskGateRules, useUpdateRiskGateRules } from "@/features/settings/hooks"
import type { RiskGateRule } from "@/features/settings/types"
import { ReasonDialog } from "@/ds/blocks/reason-dialog"
import { resolveActor } from "@/ds/identity/agent-avatar"
import { fmtAge, parseTs, toNum } from "@/lib/format"
import { useRuntime } from "@/lib/runtime/provider"
import { cn } from "cn"

type ThresholdForm = { value: number; text: string; error: string | null }

type RuleForm = {
  enabled: boolean
  thresholds: Record<string, ThresholdForm>
}

const NO_RULES: RiskGateRule[] = []

/** A 0–1 fraction as a plain percent number for display and editing: 0.05 → "5". */
function fractionAsPercent(v: unknown): string {
  const n = toNum(v)
  return n === null ? "—" : String(Number((n * 100).toFixed(4)))
}

export function RiskGateSection() {
  const { connection } = useRuntime()
  const q = useRiskGateRules()
  const historyQ = useRiskGateHistory()
  const update = useUpdateRiskGateRules()
  const rules: RiskGateRule[] = useMemo(() => sourced(q.data)?.rules ?? NO_RULES, [q.data])
  const history = sourced(historyQ.data) ?? []
  const [reasonOpen, setReasonOpen] = useState(false)
  const [form, setForm] = useState<Map<string, RuleForm>>(new Map())
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const next = new Map<string, RuleForm>()
    for (const r of rules) {
      next.set(r.key, {
        enabled: r.enabled,
        thresholds: Object.fromEntries(
          r.thresholds.map((t) => [t.key, { value: t.value, text: displayText(t), error: null }]),
        ),
      })
    }
    setForm(next)
  }, [rules])

  const formOf = useCallback(
    (key: string): RuleForm => form.get(key) ?? { enabled: true, thresholds: {} },
    [form],
  )

  const changedKeys = useMemo(() => {
    const out: string[] = []
    for (const [key, f] of form.entries()) {
      const rule = rules.find((r) => r.key === key)
      if (!rule) continue
      if (f.enabled !== rule.enabled) out.push(key)
      for (const [tkey, tv] of Object.entries(f.thresholds)) {
        const thr = rule.thresholds.find((t) => t.key === tkey)
        if (thr && tv.value !== thr.value) out.push(tkey)
      }
    }
    return out
  }, [form, rules])

  const payload = useMemo(() => {
    const limits: Record<string, unknown> = {}
    for (const [key, f] of form.entries()) {
      limits[key] = f.enabled
      for (const [tkey, tv] of Object.entries(f.thresholds)) limits[tkey] = tv.value
    }
    return limits
  }, [form])

  const displayText = (t: { unit: string; value: number }) => {
    if (t.unit === "fraction") return fractionAsPercent(t.value)
    if (t.unit === "count" || t.unit === "days") return String(Math.round(t.value))
    return String(t.value)
  }

  const parseText = useCallback(
    (t: { unit: string }, text: string): { value: number; error: string | null } => {
      // Accept what the field shows ("5", "5%", "+5.0 %") and a comma decimal separator.
      const n = toNum(text.replace(/[%+\s]/g, "").replace(",", "."))
      if (n === null || text.trim() === "") return { value: 0, error: "Enter a number" }
      if (t.unit === "fraction") return { value: n / 100, error: null }
      if (t.unit === "count" || t.unit === "days") {
        if (!Number.isInteger(n)) return { value: n, error: "Enter a whole number" }
        return { value: n, error: null }
      }
      return { value: n, error: null }
    },
    [],
  )

  const setEnabled = (ruleKey: string, v: boolean) => {
    setForm((m) => {
      const cur = m.get(ruleKey) ?? { enabled: true, thresholds: {} }
      return m.set(ruleKey, { ...cur, enabled: v })
    })
  }

  const setThresholdText = (ruleKey: string, thresholdKey: string, thr: { unit: string }, text: string) => {
    const parsed = parseText(thr, text)
    setForm((m) => {
      const cur = m.get(ruleKey) ?? { enabled: true, thresholds: {} }
      return m.set(ruleKey, { ...cur, thresholds: { ...cur.thresholds, [thresholdKey]: { value: parsed.value, text, error: parsed.error } } })
    })
  }

  const save = (reason: string) => {
    setSaving(true)
    update.mutate(
      { limits: payload, reason: reason.trim(), confirm: true },
      { onSuccess: () => setSaving(false), onError: () => setSaving(false) },
    )
  }

  if (q.isPending) return <div className="flex h-64 items-center justify-center"><span className="text-muted-foreground">Loading risk gate…</span></div>
  if (q.data?.source === "unavailable") {
    const m = q.data.note.match(/\/v1\/read\/([a-z_]+)/)
    return (
      <div className="rounded-xl border p-6 text-muted-foreground">
        The Risk gate section arrives with {`/v1/read/${m?.[1] ?? "risk_gate_rules"}`}, which the Runtime does not expose yet.
      </div>
    )
  }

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
          const f = formOf(rule.key)
          return (
            <Card key={rule.key} className="flex flex-col h-full">
              <CardHeader className="flex flex-row items-center justify-between py-4">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <CardTitle className="text-base font-semibold">{rule.label}</CardTitle>
                  <CardDescription className="text-xs">{rule.description}</CardDescription>
                </div>
                <Switch
                  checked={rule.locked ? true : f.enabled}
                  onCheckedChange={rule.locked ? undefined : (v) => setEnabled(rule.key, v)}
                  disabled={rule.locked || !connection.reachable}
                  aria-label={rule.label}
                />
                {rule.locked && <Badge variant="outline" className="ml-2">Locked</Badge>}
              </CardHeader>
              <CardContent className="flex flex-col gap-3 px-4 pb-4">
                {rule.thresholds.length === 0 && <p className="text-xs text-muted-foreground">No thresholds.</p>}
                {rule.thresholds.map((t) => {
                  // The form is filled by an effect after the first render: until then
                  // show the saved value instead of reading a missing entry.
                  const tv = f.thresholds[t.key] ?? { value: t.value, text: displayText(t), error: null }
                  const outOfBounds = tv.value < t.min - 1e-9 || tv.value > t.max + 1e-9
                  return (
                    <Field key={t.key} orientation="horizontal" className="gap-2">
                      <FieldLabel className="flex-1 text-sm">{t.key}</FieldLabel>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <Input
                          id={`risk-${rule.key}-${t.key}`}
                          type="text"
                          inputMode="decimal"
                          spellCheck={false}
                          value={tv.text}
                          disabled={rule.locked || !connection.reachable}
                          aria-invalid={outOfBounds || !!tv.error}
                          onChange={(e) => setThresholdText(rule.key, t.key, t, e.target.value)}
                          className={cn("w-32 text-right tabular-nums", outOfBounds || !!tv.error ? "ring-1 ring-destructive" : "")}
                        />
                        {t.unit === "fraction" && <span className="text-right text-xs text-muted-foreground">percent of equity</span>}
                        <FieldDescription className="text-xs">
                          {t.unit === "fraction"
                            ? `Min ${fractionAsPercent(t.min)}% · Max ${fractionAsPercent(t.max)}% · step ${fractionAsPercent(t.step)}%`
                            : `Min ${t.min} · Max ${t.max} · step ${t.step} (${t.unit})`}
                          {outOfBounds && <span className="text-destructive"> out of bounds</span>}
                          {tv.error && <span className="text-destructive ml-2">{tv.error}</span>}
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
          disabled={changedKeys.length === 0 || !connection.reachable || saving}
          onClick={() => setReasonOpen(true)}
        >
          {saving ? "Saving…" : "Save changes"}
        </Button>
        <span className="text-xs text-muted-foreground">
          {changedKeys.length} change{changedKeys.length !== 1 ? "s" : ""} not saved
        </span>
      </div>

      <Separator />
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium text-muted-foreground">Version history</h3>
        <div className="flex flex-col gap-1">
          {history.map((h) => (
            <div key={h.version} className="flex items-start gap-3 border-t py-3 text-sm first:border-t-0">
              <span className="w-10 shrink-0 font-medium tabular-nums">v{h.version}</span>
              <div className="min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium">{resolveActor(h.actor).name}</span>
                <span className="text-xs text-muted-foreground">{fmtAge(parseTs(h.ts))} · “{h.reason}”</span>
                <div className="flex flex-col gap-0.5">
                  {Object.entries(h.after).map(([k, v]) => (
                    <div key={k} className="text-xs text-muted-foreground">
                      {k} {fmtChange(k, h.before[k], v)}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ))}
          {history.length === 0 && <p className="text-xs text-muted-foreground">No changes yet.</p>}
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

function fmtChange(key: string, before: unknown, after: unknown): string {
  const b = toNum(before)
  const a = toNum(after)
  if (b !== null && a !== null) {
    if (key.endsWith("_fraction")) return `${fractionAsPercent(b)}% → ${fractionAsPercent(a)}%`
    return `${b} → ${a}`
  }
  return `${before} → ${after}`
}
