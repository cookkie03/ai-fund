# Handoff: shell + Terminal of the cockpit (Impeccable, code-led)

Repo `/home/luca/trading-agent`, starting branch `docs/agent-restart`. Reply in English, concise, action before explanation. At the end: commit and push of code and wiki (`/home/luca/trading-agent-wiki`).

## To read before

`PRODUCT.md`, `docs/frontend.md` (binding rules), `.scratch/cockpit/brief-shell-terminal.md` (brief confirmed by Luca), `.scratch/cockpit/chart-library.md` (chart library), `docs/dashboard.md` (Runtime API).

## Environment: read carefully

Claude runs on a headless Linux PC (`192.168.68.107`, user `luca`); Luca uses the Claude app on a MacBook. **Luca wants the full Impeccable experience.** Every page to open (Impeccable choice pages, Vite dev server) must be started here (for Impeccable `IMPECCABLE_QUESTION_FORCE=1`) and Luca must be given the command to run on the Mac, for example:

```bash
ssh -N -L 5173:127.0.0.1:5173 luca@192.168.68.107
```

then `open http://127.0.0.1:5173/`. Never fall back to chat questions when a page exists.

## Decisions already made (do not reopen)

- Mode **Operate**, build **code-led**, direction **category standard executed at best**, without metaphors: Luca rejected two rounds of metaphorical directions. Quality references: TradingView and IBKR TWS (Terminal); Claude app, Linear and Slack (Bridge panel and agents). Modern beautiful professional app components, single dark theme, tabular numbers.
- The "jack-of-all-trades colleague" pervades the UI: Luca reads and writes the same agent environments via Runtime; every mark shows its author.
- Stack: React, TypeScript, Vite, Tailwind, shadcn/ui; 21st.dev to discover components. Replace the existing draft in `frontend/` (it is an anti-reference).
- Chart: `lightweight-charts` v5.3 + `deepentropy/lightweight-charts-drawing`, `ChartState` adapter; indicators from Runtime. `lightweight-charts` and `dataviz` skills.

## Impeccable flow

1. `.claude/skills/impeccable/scripts/impeccable context`, then `reference/new-work.md`. The world is "canon" (category standard): annotate it as brand commitment in PRODUCT.md (already present) and write the direction contract in the surface brief (`impeccable surface-brief write`), with `seed: none (pinned)` and Luca's words that fix it.
2. Read `reference/craft-floor.md` before every UI change.
3. Build: Vite proxy to Runtime, typed `/v1` client (commands with `Idempotency-Key` and `X-Actor: cockpit`, reads, SSE with replay `Last-Event-ID`), shell, then Terminal. All brief states.
4. Verify: `impeccable first-viewport ... --capture .impeccable/review` (desktop and mobile 390 px), `impeccable detect --json`, Playwright screenshots, then `impeccable-finish-reviewer` and `impeccable-documenter` for `DESIGN.md`. Then `/impeccable critique` and `/impeccable audit`.

## Backend dependencies

Another session adds to the Runtime OHLCV bars, indicators, shared annotations, watchlist `added_by` and a dev server with fake data (`.scratch/cockpit/handoff-backend-terminal.md`). Until that work is on your branch: build shell, watchlist, orders and states with existing endpoints (`docs/dashboard.md`), and the chart behind the `ChartState` adapter. No fake production data; for development use the test Runtime (`build_test_office` + `Runtime`, see `tests/runtime/test_http.py`). When the backend branch is ready, ask Luca whether to merge it.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; `graphify update .` after code changes.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only model `my-combo`, never `free`. Heavy work to subagents.
- Do not touch backend (`runtime/`, `storage/`, etc.): the other session does it.
