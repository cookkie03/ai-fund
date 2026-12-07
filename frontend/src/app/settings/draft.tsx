import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { ArrowRightIcon, RotateCcwIcon, Undo2Icon } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { Checkbox } from "@/ds/ui/checkbox"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { NativeSelect, NativeSelectOption } from "@/ds/ui/native-select"
import { Skeleton } from "@/ds/ui/skeleton"
import { Textarea } from "@/ds/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { ToneBadge } from "@/ds/identity/status-badge"
import { commandFailure, isCommandMissing, updateSettings } from "@/features/settings/api"
import { useRefreshCfg } from "@/features/settings/hooks"
import type { SettingItem, SettingsPreview, SettingsRead, SettingValue } from "@/features/settings/types"
import { toNum } from "@/lib/format"
import { useRuntime } from "@/lib/runtime/provider"
import { cn } from "cn"

const WORDS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", auto: "Automatic within limits", manual: "You approve every order", manual_above_threshold: "You approve above a threshold" }
export const optionWord = (o: string) => WORDS[o] ?? o

export function fmtValue(item: Pick<SettingItem, "type" | "unit">, v: SettingValue): string {
  if (v === null || v === undefined || v === "") return "—"
  if (item.type === "bool") return v === true || v === "true" ? "Yes" : "No"
  if (item.type === "enum" && typeof v === "string") return optionWord(v)
  if (typeof v === "number") {
    const s = new Intl.NumberFormat("en-US", { maximumFractionDigits: item.type === "float" ? 2 : 0 }).format(v)
    if (item.unit === "$") return `$${s}`
    if (item.unit === "%") return `${s}%`
    return item.unit ? `${s} ${item.unit === "giorni" ? (v === 1 ? "day" : "days") : item.unit}` : s
  }
  return String(v)
}

const toText = (v: SettingValue): string => (v === null || v === undefined ? "" : String(v))
const same = (a: SettingValue, b: SettingValue) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-9 : a === b)

/** What was typed, as the value the Runtime expects, or why it can't be. */
export function parseDraft(item: SettingItem, text: string): { value: SettingValue; error: string | null } {
  const t = text.trim()
  if (item.type === "int" || item.type === "float") {
    const n = toNum(t.replace(/,/g, ""))
    if (n === null || t === "") return { value: null, error: "Enter a number" }
    if (item.type === "int" && !Number.isInteger(n)) return { value: n, error: "Enter a whole number" }
    if (item.min !== null && n < item.min) return { value: n, error: `Minimum ${fmtValue(item, item.min)}` }
    if (item.max !== null && n > item.max) return { value: n, error: `Maximum ${fmtValue(item, item.max)}` }
    return { value: n, error: null }
  }
  if (item.type === "bool") return { value: t === "true", error: null }
  if (item.type === "time") return /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? { value: t, error: null } : { value: t, error: "Use HH:MM" }
  if (item.type === "enum") return item.options?.includes(t) ? { value: t, error: null } : { value: t, error: "Not an allowed value" }
  return t ? { value: t, error: null } : { value: t, error: "Can't be empty" }
}

type Draft = {
  settings: SettingsRead | null
  items: Map<string, SettingItem>
  text: Record<string, string>
  set: (key: string, text: string) => void
  discard: (keys?: string[]) => void
  changes: { item: SettingItem; value: SettingValue }[]
  invalid: { item: SettingItem; error: string }[]
  reviewOpen: boolean
  setReviewOpen: (o: boolean) => void
}

const Ctx = createContext<Draft | null>(null)

/** Changes collect in one draft across sections (ST3) and are applied together with one reason. */
export function DraftProvider({ settings, children }: { settings: SettingsRead | null; children: ReactNode }) {
  const [text, setText] = useState<Record<string, string>>({})
  const [reviewOpen, setReviewOpen] = useState(false)
  const items = useMemo(() => new Map((settings?.sections ?? []).flatMap((s) => s.items).map((i) => [i.key, i])), [settings])
  const set = useCallback((key: string, t: string) => setText((d) => ({ ...d, [key]: t })), [])
  const discard = useCallback((keys?: string[]) => setText((d) => (keys ? Object.fromEntries(Object.entries(d).filter(([k]) => !keys.includes(k))) : {})), [])
  const { changes, invalid } = useMemo(() => {
    const changes: Draft["changes"] = []
    const invalid: Draft["invalid"] = []
    for (const [key, t] of Object.entries(text)) {
      const item = items.get(key)
      if (!item) continue
      const p = parseDraft(item, t)
      if (p.error) invalid.push({ item, error: p.error })
      else if (!same(p.value, item.value)) changes.push({ item, value: p.value })
    }
    return { changes, invalid }
  }, [text, items])
  useEffect(() => {
    if (!changes.length && !invalid.length) return
    const onLeave = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener("beforeunload", onLeave)
    return () => window.removeEventListener("beforeunload", onLeave)
  }, [changes.length, invalid.length])
  const value = useMemo(() => ({ settings, items, text, set, discard, changes, invalid, reviewOpen, setReviewOpen }), [settings, items, text, set, discard, changes, invalid, reviewOpen])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useDraft(): Draft {
  const c = useContext(Ctx)
  if (!c) throw new Error("useDraft outside DraftProvider")
  return c
}

function Control({ item, text, onText, invalid, disabled }: { item: SettingItem; text: string; onText: (t: string) => void; invalid: boolean; disabled: boolean }) {
  const id = `set-${item.key}`
  const opts = item.options ?? []
  if (item.type === "bool" || (item.type === "enum" && opts.length <= 3 && opts.every((o) => optionWord(o).length <= 8))) {
    const choices = item.type === "bool" ? [{ v: "false", l: "No" }, { v: "true", l: "Yes" }] : opts.map((o) => ({ v: o, l: optionWord(o) }))
    return (
      <ToggleGroup value={[text]} onValueChange={(v) => v[0] && onText(v[0])} variant="outline" size="sm" disabled={disabled} aria-label={item.label} className="w-full">
        {choices.map((c) => <ToggleGroupItem key={c.v} value={c.v} className="flex-1">{c.l}</ToggleGroupItem>)}
      </ToggleGroup>
    )
  }
  if (item.type === "enum") {
    return (
      <NativeSelect id={id} value={text} disabled={disabled} aria-invalid={invalid} onChange={(e) => onText(e.target.value)} className="w-full">
        {!opts.includes(text) && <NativeSelectOption value={text}>{text || "—"}</NativeSelectOption>}
        {opts.map((o) => <NativeSelectOption key={o} value={o}>{optionWord(o)}</NativeSelectOption>)}
      </NativeSelect>
    )
  }
  const numeric = item.type === "int" || item.type === "float"
  const unit = item.unit ? (item.unit === "giorni" ? "days" : item.unit) : null
  return (
    <span className="relative block">
      <Input id={id} type="text" placeholder={item.type === "time" ? "HH:MM" : undefined} inputMode={numeric ? "decimal" : item.type === "time" ? "numeric" : undefined} spellCheck={false} value={text} disabled={disabled} aria-invalid={invalid} onChange={(e) => onText(e.target.value)} className={cn(numeric && "text-right tabular-nums", unit && unit !== "$" && "pr-12", unit === "$" && "pl-6", item.type === "string" && "font-mono text-xs")} />
      {unit === "$" && <span className="pointer-events-none absolute inset-y-0 left-2.5 grid place-items-center text-sm text-muted-foreground">$</span>}
      {unit && unit !== "$" && <span className="pointer-events-none absolute inset-y-0 right-3 grid place-items-center text-xs text-muted-foreground">{unit}</span>}
    </span>
  )
}

/** One setting: what it is, its value, its default, when it takes effect. */
export function SettingRow({ item, label }: { item: SettingItem; label?: string }) {
  const { text, set, discard, settings } = useDraft()
  const { connection } = useRuntime()
  const drafted = item.key in text
  const t = drafted ? text[item.key] : toText(item.value)
  const parsed = drafted ? parseDraft(item, t) : { value: item.value, error: null }
  const changed = drafted && !parsed.error && !same(parsed.value, item.value)
  const custom = !same(parsed.value, item.default)
  const pending = settings?.pending_restart.includes(item.key)
  return (
    <div data-key={item.key} className={cn("grid gap-x-6 gap-y-2 rounded-lg px-3 py-3 md:grid-cols-[minmax(0,1fr)_18rem]", changed && "bg-muted", parsed.error && "bg-destructive/5")}>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <label htmlFor={`set-${item.key}`} className="text-sm font-medium" title={item.key}>{label ?? item.label}</label>
          {pending ? <ToneBadge tone="warning">Waiting for restart</ToneBadge> : item.apply === "restart" && <ToneBadge tone="outline">On restart</ToneBadge>}
          {item.capital && <ToneBadge tone="outline">Capital</ToneBadge>}
        </span>
        {item.description && <span className="text-xs text-muted-foreground">{item.description}</span>}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <Control item={item} text={t} onText={(v) => set(item.key, v)} invalid={!!parsed.error} disabled={!connection.reachable} />
        <span className="flex min-h-5 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          {parsed.error ? <span className="text-destructive">{parsed.error}</span> : changed ? <span className="inline-flex items-center gap-1 tabular-nums">now {fmtValue(item, item.value)}<ArrowRightIcon className="size-3" /><span className="text-foreground">{fmtValue(item, parsed.value)}</span></span> : <span className="tabular-nums">{custom ? `Custom · default ${fmtValue(item, item.default)}` : "Default"}</span>}
          {item.resolved && <span className="text-xs text-muted-foreground">→ {item.resolved}</span>}
          <span className="ml-auto flex items-center">
            {drafted && <Button variant="ghost" size="xs" onClick={() => discard([item.key])}><Undo2Icon />Undo</Button>}
            {custom && item.default !== null && connection.reachable && <Button variant="ghost" size="xs" onClick={() => set(item.key, toText(item.default))}><RotateCcwIcon />Default</Button>}
          </span>
        </span>
      </div>
    </div>
  )
}

export function SettingsGroup({ title, items, labelOf }: { title?: string; items: SettingItem[]; labelOf?: (i: SettingItem) => string }) {
  if (!items.length) return null
  return (
    <section className="flex flex-col gap-1">
      {title && <h3 className="px-3 text-sm font-medium text-muted-foreground">{title}</h3>}
      <div className="flex flex-col rounded-xl border p-1">{items.map((i) => <SettingRow key={i.key} item={i} label={labelOf?.(i)} />)}</div>
    </section>
  )
}

export function PendingRestart() {
  const { settings, items } = useDraft()
  const keys = settings?.pending_restart ?? []
  if (!keys.length) return null
  return (
    <Alert>
      <AlertTitle>{keys.length === 1 ? "One change waits" : `${keys.length} changes wait`} for the Runtime to restart</AlertTitle>
      <AlertDescription>Saved, but the previous value applies until then: {keys.map((k) => items.get(k)?.label ?? k).join(", ")}.</AlertDescription>
    </Alert>
  )
}

/** The draft bar (ST3): count, Discard, Review and apply. */
export function DraftBar() {
  const { changes, invalid, discard, setReviewOpen } = useDraft()
  const { connection } = useRuntime()
  const n = changes.length + invalid.length
  if (!n) return null
  return (
    <div className="pointer-events-none sticky bottom-0 z-20 flex justify-center pt-3 pb-4">
      <div role="region" aria-label="Unsaved changes" className="pointer-events-auto flex w-full max-w-xl items-center gap-2 rounded-xl bg-popover py-2 pr-2 pl-4 shadow-lg ring-1 ring-foreground/10">
        <span className="min-w-0 flex-1 truncate text-sm"><span className="font-medium">{changes.length} {changes.length === 1 ? "change" : "changes"}</span>{invalid.length > 0 && <span className="text-destructive"> · {invalid.length} to fix</span>}</span>
        <Button variant="ghost" size="sm" onClick={() => discard()}>Discard</Button>
        <Button size="sm" disabled={!changes.length || invalid.length > 0 || !connection.reachable} onClick={() => setReviewOpen(true)}>Review and apply</Button>
      </div>
    </div>
  )
}

const agentOf = (k: string) => (k.startsWith("agents.") ? k.split(".")[1].replace(/_/g, " ") : null)

/** Review (ST3): the Runtime checks every value first; before → after; one required reason; capital asks for explicit confirmation. */
export function ReviewDialog() {
  const { changes, reviewOpen, setReviewOpen, discard } = useDraft()
  const { client, connection } = useRuntime()
  const refresh = useRefreshCfg()
  const [preview, setPreview] = useState<SettingsPreview | null>(null)
  const [previewError, setPreviewError] = useState<unknown>(null)
  const [loading, setLoading] = useState(false)
  const [reason, setReason] = useState("")
  const [capitalOk, setCapitalOk] = useState(false)
  const [refusal, setRefusal] = useState<string[] | null>(null)
  const [failure, setFailure] = useState<unknown>(null)
  const [sending, setSending] = useState(false)
  const payload = useMemo(() => Object.fromEntries(changes.map((c) => [c.item.key, c.value])), [changes])
  const capital = changes.some((c) => c.item.capital)
  const restart = changes.some((c) => c.item.apply === "restart")

  useEffect(() => {
    if (!reviewOpen) return
    let alive = true
    setPreview(null); setPreviewError(null); setRefusal(null); setFailure(null); setLoading(true)
    updateSettings(client, { changes: payload, reason: reason.trim() || "preview", confirm: false, dry_run: true })
      .then((r) => alive && setPreview(r.data ?? { changes: [], warnings: r.ok ? [] : r.reasons }))
      .catch((e) => alive && setPreviewError(e))
      .finally(() => alive && setLoading(false))
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewOpen, client, payload])

  const rows = changes.map((c) => ({ ...c, p: preview?.changes.find((x) => x.key === c.item.key) ?? null }))
  const rejected = rows.filter((r) => r.p && !r.p.ok).length
  const reasonOk = reason.trim().length >= 5
  const canSend = !!preview && !rejected && reasonOk && (!capital || capitalOk) && connection.reachable && !sending

  const submit = async () => {
    setRefusal(null); setFailure(null); setSending(true)
    try {
      const r = await updateSettings(client, { changes: payload, reason: reason.trim(), confirm: capital ? capitalOk : false, dry_run: false })
      if (!r.ok) { setRefusal(r.reasons); if (r.data) setPreview(r.data); return }
      toast.success(changes.length === 1 ? "Setting updated" : `${changes.length} settings updated`, { description: restart ? "Some apply from the next Runtime restart." : undefined })
      discard(changes.map((c) => c.item.key)); setReason(""); setCapitalOk(false); setReviewOpen(false)
    } catch (e) {
      setFailure(e)
    } finally {
      setSending(false)
      refresh("settings", "agents", "health")
    }
  }

  return (
    <Surface open={reviewOpen} onOpenChange={setReviewOpen} wide title={`Review ${changes.length === 1 ? "the change" : `${changes.length} changes`}`} description="The Runtime checks every value before saving. Each version is recorded with you as the author, the reason and the values before and after."
      footer={<><Button variant="outline" onClick={() => setReviewOpen(false)}>Keep editing</Button><Button disabled={!canSend} onClick={submit}>{sending ? "Applying…" : "Apply"}</Button></>}>
      <div className="flex flex-col gap-4">
        {loading ? <Skeleton className="h-24" /> : isCommandMissing(previewError) ? (
          <Alert><AlertTitle>Not available yet</AlertTitle><AlertDescription>The Runtime does not expose update_settings yet: your changes stay in the draft.</AlertDescription></Alert>
        ) : previewError ? <p role="alert" className="text-sm text-destructive">Preview failed: {commandFailure(previewError, "update_settings")}</p> : null}
        <ul className="flex flex-col gap-1.5" aria-label="Changes">
          {rows.map(({ item, value, p }) => (
            <li key={item.key} className={cn("flex flex-col gap-1 rounded-lg px-3 py-2.5", p && !p.ok ? "bg-destructive/5" : "bg-muted")}>
              <span className="flex flex-wrap items-center gap-x-2 text-sm">
                <span className="font-medium">{item.label}</span>
                {agentOf(item.key) && <span className="text-muted-foreground capitalize">{agentOf(item.key)}</span>}
                <span className="ml-auto inline-flex items-center gap-1.5 tabular-nums text-muted-foreground">{fmtValue(item, item.value)}<ArrowRightIcon className="size-3" /><span className="text-foreground">{fmtValue(item, value)}</span></span>
              </span>
              <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {(p?.apply ?? item.apply) === "restart" ? <ToneBadge tone="warning">From the next restart</ToneBadge> : <span>Applies now, from the next cycle</span>}
                {item.capital && <ToneBadge tone="outline">Capital</ToneBadge>}
              </span>
              {p && !p.ok && <span className="text-sm text-destructive">{p.reason ?? "Refused without a reason"}</span>}
            </li>
          ))}
        </ul>
        {preview?.warnings.map((w) => <Alert key={w}><AlertDescription>{w}</AlertDescription></Alert>)}
        {rejected > 0 && <p className="text-sm text-destructive">{rejected === 1 ? "One value was refused" : `${rejected} values were refused`}: fix or undo it on the page, then review again.</p>}
        <Field>
          <FieldLabel htmlFor="settings-reason">Reason</FieldLabel>
          <Textarea id="settings-reason" rows={2} value={reason} placeholder="e.g. More frequent cycles in the first hour of the session" onChange={(e) => setReason(e.target.value)} />
          <FieldDescription>Required, at least 5 characters. It stays in the history.</FieldDescription>
        </Field>
        {capital && (
          <label className="flex items-start gap-3 rounded-lg border p-3 text-sm">
            <Checkbox checked={capitalOk} onCheckedChange={(v) => setCapitalOk(v === true)} className="mt-0.5" />
            <span><span className="font-medium">I confirm a change that touches capital.</span> <span className="text-muted-foreground">It changes who approves orders before they reach the broker. The Risk Gate stays sovereign in every mode.</span></span>
          </label>
        )}
        {failure ? <p role="alert" className="text-sm text-destructive">{commandFailure(failure, "update_settings")}</p> : null}
        {refusal && <Alert variant="destructive"><AlertTitle>Refused by the Runtime</AlertTitle><AlertDescription>{refusal.join(" · ")}</AlertDescription></Alert>}
      </div>
    </Surface>
  )
}
