/** A setting as text while it is being edited, and back: what is shown, and what is sent to the program. */
import { toNum } from "@/lib/format"
import type { ReadAnswer } from "@/lib/runtime/client"

export type SettingItem = ReadAnswer<"settings">["sections"][number]["items"][number]
export type SettingValue = SettingItem["value"]

const WORDS: Record<string, string> = {
  low: "Low", medium: "Medium", high: "High", auto: "Automatic within limits", manual: "You approve every order",
}
/** The words shown for a choice. */
export const optionWord = (option: string) => WORDS[option] ?? option

/** A saved value as the user reads it, for example "3 days", "$5" or "SPY 0.02". */
export function fmtValue(item: Pick<SettingItem, "type" | "unit">, value: SettingValue): string {
  if (value === null || value === "") return "—"
  if (typeof value === "object") return toText(value).replaceAll("\n", ", ") || "—"
  if (item.type === "enum" && typeof value === "string") return optionWord(value)
  if (typeof value !== "number") return String(value)
  const shown = new Intl.NumberFormat("en-US", { maximumFractionDigits: item.type === "float" ? 3 : 0 }).format(value)
  if (item.unit === "$") return `$${shown}`
  if (!item.unit) return shown
  return `${shown} ${item.unit === "days" && value === 1 ? "day" : item.unit}`
}

/** A value as the editor holds it: a list is comma-separated, a map is one "NAME number" per line. */
export function toText(value: SettingValue): string {
  if (value === null) return ""
  if (Array.isArray(value)) return value.join(", ")
  if (typeof value === "object") return Object.entries(value).map(([name, number]) => `${name} ${number}`).join("\n")
  return String(value)
}

/** True when two values are equal; the order of the names of a map does not count. */
export function sameValue(a: SettingValue, b: SettingValue): boolean {
  /** A value as one text that can be compared. */
  const key = (v: SettingValue) =>
    JSON.stringify(v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v).sort(([x], [y]) => x.localeCompare(y)) : v)
  return key(a) === key(b)
}

/** The number typed, or why it is not accepted. */
function parseNumber(item: SettingItem, text: string): { value: number | null; error: string | null } {
  const n = toNum(text.replace(/,/g, ""))
  if (n === null) return { value: null, error: "Enter a number" }
  if (item.type === "int" && !Number.isInteger(n)) return { value: n, error: "Enter a whole number" }
  if (item.min !== null && n < item.min) return { value: n, error: `Minimum ${fmtValue(item, item.min)}` }
  if (item.max !== null && n > item.max) return { value: n, error: `Maximum ${fmtValue(item, item.max)}` }
  return { value: n, error: null }
}

/** The "NAME number" lines of a map, or the first line that is wrong. */
function parseMap(item: SettingItem, text: string): { value: Record<string, number>; error: string | null } {
  const value: Record<string, number> = {}
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const [name, number = "", extra] = line.split(/\s+/)
    const parsed = parseNumber(item, number)
    if (extra !== undefined || parsed.value === null || parsed.error) {
      return { value, error: `"${line}": ${parsed.error ?? "write one name and one number"}` }
    }
    value[name.toUpperCase()] = parsed.value
  }
  return { value, error: null }
}

/**
 * What was typed, as the value the program expects, or why it can't be. Whether a text may be left empty is
 * checked by the program.
 */
export function parseDraft(item: SettingItem, text: string): { value: SettingValue; error: string | null } {
  const t = text.trim()
  if (item.type === "int" || item.type === "float") {
    // An empty budget means "no budget".
    if (t === "" && item.key.endsWith(".daily_budget_usd")) return { value: "", error: null }
    return parseNumber(item, t)
  }
  if (item.type === "map") return parseMap(item, text)
  if (item.type === "list") return { value: t.split(/[\s,]+/).filter(Boolean).map((s) => s.toUpperCase()), error: null }
  if (item.type === "time") return /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? { value: t, error: null } : { value: t, error: "Use HH:MM" }
  if (item.type === "enum" && !item.options?.includes(t)) return { value: t, error: "Not an allowed value" }
  return { value: t, error: null }
}
