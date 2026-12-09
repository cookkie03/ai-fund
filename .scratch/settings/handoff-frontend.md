# Handoff: Settings page (frontend, Impeccable, code-led)

Repo `/home/luca/trading-agent`. Start from the page branch **`configurazioni-frontend`** (created from `main`: shell, Terminal, Office, Portfolio and ticker page in Legend style) in your own worktree. Reply in English, concise, action before explanation. At the end of the work: commit on your worktree branch; the merge into `configurazioni-frontend` and the PR to `main` are done by the main session.

## To read first

`.scratch/settings/brief.md` (Luca's decisions, including placement by consistency), **`.scratch/settings/handoff-backend.md` (binding JSON contract)**, `PRODUCT.md`, `DESIGN.md`, `docs/frontend.md`, `.impeccable/design.json`, `.impeccable/surfaces/`, the code of `frontend/src/shell/` (`nav.ts`, `App.tsx`), `frontend/src/features/portfolio/` and `frontend/src/pages/portafoglio/` (risk limit editing with preview, confirmation, reason and history: **the model to reuse**), `frontend/src/features/office/` (honest sources).

## What to build

Page **`/configurazioni`** (flag it as built in `nav.ts`), like the settings of a professional product (references: Linear, Raycast, macOS Settings; tool density, not web form density):

1. **Index** on the left with the sections: Agents, Providers and keys, Market and hours, Data and storage, Runtime health; plus an **«Elsewhere»** group with links to Risk limits (Portfolio, «Risk and constraints» tab), News sources (News), Watchlist (Terminal), Costs and tokens (Office). Sections in the URL (`/configurazioni/agenti`, etc.).
2. **Settings** (`settings`): each entry with label, description, value, default, unit, limits, a «modified» mark against the default, an «applies from the next restart» mark. Draft edit → **preview** (`update_settings` with `dry_run:true`: old → new, outcome per entry, warnings) → mandatory reason → confirmation (explicit for `capital:true`, as in Portfolio). Banner with the changes pending restart. **History** with restore of a version.
3. **Agents**: table of the agents (`agent_configs`) with model, endpoint, effort, budget, today's cost (link to Office for details) and prompt version; for each agent, a **prompt** editor (monospace, character count) with **diff** against the active version before confirmation, reason, version history with restore, «applies from the next cycle» warning.
4. **Providers and keys** (`secrets`): for each key state (set from store / from environment / missing), last 4 digits, date, outcome of the last test; **write-only field** (password type, never pre-filled, cleared after sending, no value in global state, query cache, logs or URL), explicit confirmation for the broker keys, «Test connection», «Remove». After saving, show only the returned outcome.
5. **Data and storage**: retention, DB and WAL size against the threshold, backup with «Create backup» and list.
6. **Runtime health** (`runtime_health`): version and commit, uptime, jobs with last/next run and errors, latest errors, SSE clients, broker and LLM provider status; live update (`health.changed`).
7. **Phone 390 px**: index as a list, section as a page, full-screen prompt editor, stacked diff.

## Environment

Headless Linux PC (`192.168.68.107`, user `luca`); Luca uses a MacBook and wants the full Impeccable experience (`IMPECCABLE_QUESTION_FORCE=1`). Ports: synthetic Runtime **8777** (`uv run python scripts/dev_cockpit_server.py --port 8777 --db data/dev-cockpit-configurazioni-fe.db`), Vite **5182** (`COCKPIT_PORT=5182 COCKPIT_RUNTIME_URL=http://127.0.0.1:8777 npx vite`); check with `ss -ltn`. A Vite 403 on the font with `node_modules` symlinked from outside is harmless. Commands for Luca on the Mac:

```bash
ssh -N -L 5182:127.0.0.1:5182 luca@192.168.68.107
```
```bash
open http://127.0.0.1:5182/configurazioni
```

## Decisions already made

Mode **Operate**, build **code-led**, world **Legend**: extend `DESIGN.md`, no new direction. Settings does not duplicate what lives in other pages: it links to it. The keys never come back to the frontend.

## Impeccable flow

`impeccable context --target frontend/src` once, `reference/new-work.md`, surface brief for Settings, `reference/craft-floor.md` before every UI change; build with all the states (loading, default values, draft changes, preview with a rejected entry, confirmation for `capital`, change pending restart, empty history, long prompt diff, missing key / from environment / failed test, failing job, DB over threshold, Runtime unreachable, endpoint not yet exposed), desktop and 390 px; verify with first-viewport, `impeccable detect`, Playwright, finish review, critique, audit and update of `DESIGN.md`. If the Sonnet and Haiku subagents return «model not found», evaluate inline according to the rubrics and say so in the report.

## Dependencies

The backend will arrive later, from one of Luca's CLI sessions on the same branch. Until it exists: typed adapters **with exactly the contract names**, «not available» states that name the endpoint, no fake data in production; fixtures only behind `COCKPIT_SETTINGS_FIXTURES` (like the others in `vite.config.ts`). Touch the shell only for the route and links.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; `graphify update .` after changes. Serena for the code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- `claude -p` delegations: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not touch `runtime/`, `storage/`, `workflows/`, `tools/`, `execution/`, `scripts/`, `config/`, `prompts/`, `data/`.
- Do not commit `data/*.db*`, `.serena/`, `frontend/tsconfig.tsbuildinfo`, `.env`.
- Checks: `npx tsc -b --noEmit` and `npm run build` in `frontend/`.
- Note in `.scratch/settings/wiki-notes-frontend.md` what to record in the wiki and which adapters are waiting for the backend.
