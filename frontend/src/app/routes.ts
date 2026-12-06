import type { Section } from "@/ds/blocks/shell"

/** Paths of the app (DECISIONS §6: English routes). */
export const PATH: Record<Section, string> = {
  home: "/",
  portfolio: "/portfolio",
  decisions: "/decisions",
  agents: "/agents",
  markets: "/markets",
  news: "/news",
  assistant: "/assistant",
  settings: "/settings",
}

export const instrumentPath = (symbol: string) => `/instrument/${encodeURIComponent(symbol.toUpperCase())}`
export const agentPath = (agent: string) => `/agents/${encodeURIComponent(agent)}`
export const settingsPath = (section?: string) => (section ? `/settings/${section}` : "/settings")

/** Which nav item a path belongs to. */
export function sectionOf(pathname: string): Section {
  if (pathname.startsWith("/portfolio") || pathname.startsWith("/instrument")) return "portfolio"
  if (pathname.startsWith("/decisions")) return "decisions"
  if (pathname.startsWith("/agents")) return "agents"
  if (pathname.startsWith("/markets")) return "markets"
  if (pathname.startsWith("/news")) return "news"
  if (pathname.startsWith("/assistant")) return "assistant"
  if (pathname.startsWith("/settings")) return "settings"
  return "home"
}

export const SECTION_LABEL: Record<Section, string> = {
  home: "Home",
  portfolio: "Portfolio",
  decisions: "Decisions",
  agents: "Agents",
  markets: "Markets",
  news: "News",
  assistant: "Assistant",
  settings: "Settings",
}

/** Old settings section ids and their English ones. */
const LEGACY_SETTINGS: Record<string, string> = { agenti: "agents", chiavi: "keys", mercato: "market", dati: "data", salute: "health" }

/** What a legacy path's remainder becomes: /configurazioni/agenti/pm → /settings/agents?agent=pm. */
export type Tail = (rest: string) => { path: string; params?: Record<string, string> }

const keepTail: Tail = (rest) => ({ path: rest ? `/${rest}` : "" })
const settingsTail: Tail = (rest) => {
  const [sec, agent] = rest.split("/").filter(Boolean)
  const id = sec ? LEGACY_SETTINGS[sec] ?? sec : ""
  return { path: id ? `/${id}` : "", params: id === "agents" && agent ? { agent } : undefined }
}

/** Old Italian paths and where they live now; a Tail keeps what follows the prefix. */
export const REDIRECTS: [string, string, Tail?][] = [
  ["/assistente", "/assistant"],
  ["/terminale", "/markets"],
  ["/ufficio", "/agents", keepTail],
  ["/portafoglio", "/portfolio"],
  ["/notizie", "/news"],
  ["/configurazioni", "/settings", settingsTail],
]

/** Where a legacy link lands: query and hash always survive (/terminale?t=AAPL → /markets?t=AAPL). */
export function legacyTarget(to: string, rest: string | undefined, search: string, hash: string, tail?: Tail): string {
  const t = tail ? tail((rest ?? "").replace(/^\/+|\/+$/g, "")) : { path: "" }
  const q = new URLSearchParams(search)
  for (const [k, v] of Object.entries(t.params ?? {})) q.set(k, v)
  const qs = q.toString()
  return `${to}${t.path}${qs ? `?${qs}` : ""}${hash}`
}
