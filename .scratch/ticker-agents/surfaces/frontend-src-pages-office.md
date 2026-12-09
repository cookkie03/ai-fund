---
version: 1
slug: "frontend-src-pages-ufficio"
primary_target: "frontend/src/pages/ufficio"
related_targets: ["frontend/src/features/office"]
---

# Surface brief: Office (`/ufficio`)

Mode: **Operate**. Build path: code-led. World: Legend (DESIGN.md), extended, not replaced. Sources: `.scratch/cockpit/brief-office.md` (2026-11-22) and `.scratch/ticker-agents/brief.md` (two-level office, 2026-11-22). Composition chosen by Luca 2026-11-22: "team, desk, proposals, making the UI implicitly hint (unconsciously) at the agent graph structure on the backend".

## Scope
Audience: Luca as the office's wildcard colleague, desktop and phone. Job: see who works on what across two levels (core team: PM + specialists; desk of per-ticker agents, 3 to 40), see proposals waiting for the PM and decide in its place (`decide_proposal`, `confirm:true`), read every chat, watch tool calls, write, assign tasks, see cost and tokens. Keep everything that works today. Contract field names from `.scratch/ticker-agents/handoff-backend.md` verbatim; missing reads say which endpoint they wait for.

## Direction contract
THESIS: the office as an org you can read without a chart. The hierarchy PM → ticker agents → specialists is carried by placement, reading order and shared marks (ticker tags, avatars), never by a drawn graph. Refuses KPI dashboard and node-and-edge diagram.
OWN-WORLD: Legend graphite tiles, filled author avatars (porcelain for ticker agents, author colours for core team), status dots, segmented filters, 12/8/6/4 radii, colour only for meaning.
STORY: Luca reads left to right: the PM with its queue of proposals, the ticker agent desk reporting to it, the specialists they call on. Hovering a ticker row lights the specialists working on that ticker; hovering a specialist lights its tickers. He decides a proposal, opens a ticker agent (chat, tools, strong link to dossier) or the PM (chat, tools, proposal queue).
FIRST VIEWPORT: desktop 1440: title + one-line summary + Assign task. Three columns: left 340 px PM seat with "Waiting for PM" under it (ticker, direction, conviction, sizing, R:R, waiting time, Decide); centre Ticker Desk tile (filters All / Under analysis / Waiting for PM / In portfolio / Inactive, dense 40 px rows); right 300 px specialists as stacked seats, then Recent conversations. Costs and tokens under the desk. Phone: PM + proposals, desk list with scrolling filters, specialists, recent, usage.
FORM: three-column reading order of the agent graph; seed: none (pinned) — "team, desk, proposals". Signature interaction: cross-highlight between ticker rows and specialists (dims the rest, as the chart's author layers). Motion: tile-enter, 150 ms state colour, `.agent-working` breathing, `.expand` disclosures.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Unresolved
Ticker-agent reads (`kind`, `ticker`, `supervisor` on agents; `proposals`; `dossiers`) land with `ticker-agents-backend`.
