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

/** Old Italian paths and where they live now; `true` keeps the rest of the path (/ufficio/pm → /agents/pm). */
export const REDIRECTS: [string, string, boolean?][] = [
  ["/assistente", "/assistant"],
  ["/terminale", "/markets"],
  ["/ufficio", "/agents", true],
  ["/portafoglio", "/portfolio"],
  ["/notizie", "/news"],
  ["/configurazioni", "/settings"],
]

/** Where a legacy link lands: query and hash always survive (/terminale?t=AAPL → /markets?t=AAPL). */
export function legacyTarget(to: string, rest: string | undefined, search: string, hash: string, keepPath = false): string {
  const tail = keepPath && rest ? `/${rest.replace(/^\/+/, "")}` : ""
  return `${to}${tail}${search}${hash}`
}
