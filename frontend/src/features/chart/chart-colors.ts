// The chart keeps TradingView's own look (DECISIONS §1: the chart is never restyled). These are lightweight-charts'
// default dark-theme colours, fixed here and nowhere else; the app's design tokens never reach the canvas.

export const TV = {
  ground: "rgb(19, 23, 34)",
  line: "rgb(42, 46, 57)",
  lineStrong: "rgb(54, 58, 69)",
  fgSubtle: "rgb(120, 123, 134)",
  fgMuted: "rgb(178, 181, 190)",
  raised: "rgb(30, 34, 45)",
  up: "rgb(38, 166, 154)",
  down: "rgb(239, 83, 80)",
  accent: "rgb(41, 98, 255)",
  warn: "rgb(255, 152, 0)",
}

/** Who drew a level, as the chart shows it: the author's initials on the line and one TradingView colour per role. */
export function chartAuthor(actor: string | null | undefined): { id: string; initials: string; color: string; human: boolean } {
  const id = (actor ?? "").trim().toLowerCase()
  if (!id || ["luca", "user", "cockpit", "cli", "telegram"].includes(id)) return { id: "luca", initials: "You", color: TV.warn, human: true }
  if (id === "risk_manager") return { id, initials: "RM", color: TV.down, human: false }
  if (id === "portfolio_manager") return { id, initials: "PM", color: TV.up, human: false }
  const scoped = /^(ticker|bond|company|topic):(.+)$/.exec(id)
  if (scoped) return { id, initials: scoped[2].slice(0, 2).toUpperCase(), color: TV.accent, human: false }
  const initials = id.split(/[_\s-]+/).map((w) => w[0] ?? "").join("").slice(0, 2).toUpperCase() || "AG"
  return { id, initials, color: TV.accent, human: false }
}

/** Same colour with alpha, for canvas fills. */
export function withAlpha(color: string, alpha: number): string {
  if (color.startsWith("rgb(")) return color.replace("rgb(", "rgba(").replace(")", `, ${alpha})`)
  if (color.startsWith("rgba(")) return color.replace(/,\s*[\d.]+\)$/, `, ${alpha})`)
  return color
}
