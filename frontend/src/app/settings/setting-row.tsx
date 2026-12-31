/** One setting on the page: what it is, the editor for its type, and what changes. */
import { ArrowRightIcon, RotateCcwIcon, Undo2Icon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { Input } from "@/ds/ui/input"
import { NativeSelect, NativeSelectOption } from "@/ds/ui/native-select"
import { Skeleton } from "@/ds/ui/skeleton"
import { Textarea } from "@/ds/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { ToneBadge } from "@/ds/identity/status-badge"
import { useDraft } from "@/app/settings/draft"
import { fmtValue, optionWord, parseDraft, sameValue, toText, type SettingItem } from "@/features/settings/values"
import { useRuntime } from "@/lib/runtime/provider"
import { cn } from "cn"

/** Help that says more than the description the program sends. */
const HELP: Record<string, string> = {
  "data.sec_user_agent":
    "Free, no key needed: the SEC asks every program that downloads filings to say who it is, for example a name and an e-mail address. Without it no request is sent to the SEC.",
}
/** The text under the name of a setting. */
export const helpOf = (item: SettingItem) => HELP[item.key] ?? item.description

/** The editor that fits the type of a setting; a type the page does not know is edited as text. */
export function Control({ item, text, onText, invalid, disabled }: {
  item: SettingItem
  text: string
  onText: (t: string) => void
  invalid: boolean
  disabled: boolean
}) {
  const id = `set-${item.key}`
  const options = item.options ?? []
  if (item.type === "enum" && options.length <= 3 && options.every((o) => optionWord(o).length <= 8)) {
    return (
      <ToggleGroup value={[text]} onValueChange={(v) => v[0] && onText(v[0])} variant="outline" size="sm" disabled={disabled} aria-label={item.label} className="w-full">
        {options.map((o) => <ToggleGroupItem key={o} value={o} className="flex-1">{optionWord(o)}</ToggleGroupItem>)}
      </ToggleGroup>
    )
  }
  if (item.type === "enum") {
    return (
      <NativeSelect id={id} value={text} disabled={disabled} aria-invalid={invalid} onChange={(e) => onText(e.target.value)} className="w-full">
        {!options.includes(text) && <NativeSelectOption value={text}>{text || "—"}</NativeSelectOption>}
        {options.map((o) => <NativeSelectOption key={o} value={o}>{optionWord(o)}</NativeSelectOption>)}
      </NativeSelect>
    )
  }
  if (item.type === "list" || item.type === "map") {
    return <Textarea id={id} rows={item.type === "map" ? 4 : 2} spellCheck={false} value={text} disabled={disabled} aria-invalid={invalid} placeholder={item.type === "map" ? "One per line: SPY 0.02" : "Separated by commas: AAPL, MSFT"} onChange={(e) => onText(e.target.value)} className="font-mono text-xs" />
  }
  const numeric = item.type === "int" || item.type === "float"
  const unit = item.unit
  return (
    <span className="relative block">
      <Input id={id} type="text" placeholder={item.type === "time" ? "HH:MM" : undefined} inputMode={numeric ? "decimal" : item.type === "time" ? "numeric" : undefined} spellCheck={false} value={text} disabled={disabled} aria-invalid={invalid} onChange={(e) => onText(e.target.value)} className={cn(numeric && "text-right tabular-nums", unit === "$" && "pl-6", item.type === "string" && "font-mono text-xs")} style={unit && unit !== "$" ? { paddingRight: `${unit.length * 0.5 + 1.25}rem` } : undefined} />
      {unit === "$" && <span className="pointer-events-none absolute inset-y-0 left-2.5 grid place-items-center text-sm text-muted-foreground">$</span>}
      {unit && unit !== "$" && <span className="pointer-events-none absolute inset-y-0 right-3 grid place-items-center text-xs text-muted-foreground">{unit}</span>}
    </span>
  )
}

/** One setting: what it is, its value, its default, when it takes effect. */
export function SettingRow({ item }: { item: SettingItem }) {
  const { text, set, discard, settings } = useDraft()
  const { connection } = useRuntime()
  const drafted = item.key in text
  const t = drafted ? text[item.key] : toText(item.value)
  const parsed = drafted ? parseDraft(item, t) : { value: item.value, error: null }
  const changed = drafted && !parsed.error && !sameValue(parsed.value, item.value)
  const custom = !sameValue(parsed.value, item.default)
  const pending = settings?.pending_restart.includes(item.key)
  return (
    <div data-key={item.key} className={cn("grid gap-x-6 gap-y-2 rounded-lg px-3 py-3 md:grid-cols-[minmax(0,1fr)_18rem]", changed && "bg-muted", parsed.error && "bg-destructive/5")}>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <label htmlFor={`set-${item.key}`} className="text-sm font-medium" title={item.key}>{item.label}</label>
          {pending ? <ToneBadge tone="warning">Waiting for restart</ToneBadge> : item.apply === "restart" && <ToneBadge tone="outline">On restart</ToneBadge>}
          {item.capital && <ToneBadge tone="outline">Capital</ToneBadge>}
        </span>
        <span className="text-xs text-muted-foreground">{helpOf(item)}</span>
        {pending && <span className="text-xs text-warning">In use until the restart: {fmtValue(item, item.running)}</span>}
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

/** Some settings in one box, with an optional title. */
export function SettingsGroup({ title, items }: { title?: string; items: SettingItem[] }) {
  if (!items.length) return null
  return (
    <section className="flex flex-col gap-1">
      {title && <h3 className="px-3 text-sm font-medium text-muted-foreground">{title}</h3>}
      <div className="flex flex-col rounded-xl border p-1">{items.map((i) => <SettingRow key={i.key} item={i} />)}</div>
    </section>
  )
}

/** The settings of one section of the program, all or those `filter` keeps. */
export function SectionSettings({ section, filter, untitled }: {
  section: string
  filter?: (item: SettingItem) => boolean
  untitled?: boolean
}) {
  const { settings } = useDraft()
  // A failed read is named at the top of the page.
  if (!settings) return <Skeleton className="h-48" />
  const found = settings.sections.find((s) => s.id === section)
  if (!found) return null
  // The approval mode is shown with the accounts.
  const items = found.items.filter((i) => i.key !== "approval_mode" && (!filter || filter(i)))
  return <SettingsGroup title={untitled ? undefined : found.title} items={items} />
}
