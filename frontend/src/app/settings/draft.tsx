/** The changes typed on the Settings page and not yet applied: one draft across all its sections. */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { Alert, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { parseDraft, sameValue, type SettingItem, type SettingValue } from "@/features/settings/values"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useRuntime } from "@/lib/runtime/provider"

type Draft = {
  settings: ReadAnswer<"settings"> | null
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
export function DraftProvider({ settings, children }: { settings: ReadAnswer<"settings"> | null; children: ReactNode }) {
  const [text, setText] = useState<Record<string, string>>({})
  const [reviewOpen, setReviewOpen] = useState(false)
  const items = useMemo(() => new Map((settings?.sections ?? []).flatMap((s) => s.items).map((i) => [i.key, i])), [settings])
  /** Writes what was typed for one setting. */
  const set = useCallback((key: string, t: string) => setText((d) => ({ ...d, [key]: t })), [])
  /** Forgets the typed values of some settings, or of all. */
  const discard = useCallback((keys?: string[]) => setText((d) => (keys ? Object.fromEntries(Object.entries(d).filter(([k]) => !keys.includes(k))) : {})), [])
  const { changes, invalid } = useMemo(() => {
    const changes: Draft["changes"] = []
    const invalid: Draft["invalid"] = []
    for (const [key, t] of Object.entries(text)) {
      const item = items.get(key)
      if (!item) continue
      const p = parseDraft(item, t)
      if (p.error) invalid.push({ item, error: p.error })
      else if (!sameValue(p.value, item.value)) changes.push({ item, value: p.value })
    }
    return { changes, invalid }
  }, [text, items])
  useEffect(() => {
    if (!changes.length && !invalid.length) return
    /** Asks before leaving the page with changes not saved. */
    const onLeave = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener("beforeunload", onLeave)
    return () => window.removeEventListener("beforeunload", onLeave)
  }, [changes.length, invalid.length])
  const value = useMemo(() => ({ settings, items, text, set, discard, changes, invalid, reviewOpen, setReviewOpen }), [settings, items, text, set, discard, changes, invalid, reviewOpen])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** The draft of the page. */
export function useDraft(): Draft {
  const c = useContext(Ctx)
  if (!c) throw new Error("useDraft outside DraftProvider")
  return c
}

/** The saved changes that apply only after a restart. */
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
