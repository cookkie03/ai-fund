# Handoff: Portfolio cockpit page (Impeccable, code-led)

Repo `/home/luca/trading-agent`, starting branch `feat/cockpit-frontend` (shell, Terminal and Office in Legend style, already merged). Reply in English, concise, action before explanation. At the end: commit on your branch (not on `feat/cockpit-frontend`: the merge is decided by Luca).

## To read before

`PRODUCT.md`, `docs/frontend.md`, `.scratch/cockpit/brief-portfolio.md` (brief confirmed by Luca), **`.scratch/cockpit/handoff-backend-portfolio.md` (binding JSON contract)**, `DESIGN.md` and `.impeccable/design.json` (Legend system), `docs/dashboard.md`, existing code in `frontend/src/` (shell, Terminal, Office: `features/office/` is the model for adapters and honest sources).

## Environment

Headless Linux PC (`192.168.68.107`, user `luca`); Luca uses a MacBook and wants the full Impeccable experience. Impeccable pages served with `IMPECCABLE_QUESTION_FORCE=1`. Free ports for you: synthetic Runtime **8769** (`uv run python scripts/dev_cockpit_server.py --port 8769 --db data/dev-cockpit-portafoglio-fe.db`), Vite **5178** (`COCKPIT_PORT=5178 COCKPIT_RUNTIME_URL=http://127.0.0.1:8769 npx vite`). Check they're free with `ss -ltn` first. Luca's commands on Mac:

```bash
ssh -N -L 5178:127.0.0.1:5178 luca@192.168.68.107
```
```bash
open http://127.0.0.1:5178/portafoglio
```

## Decisions already made (do not reopen)

- Mode **Operate**, build **code-led**, world **Legend** existing: extend `DESIGN.md` system, no new direction. References: professional information first (IBKR Portfolio Analyst as content bar), modern Revolut and Trade Republic feel without their data poverty; Robinhood Legend refinement, macOS Stocks, Linear.
- Structure: **overview at top + tabs** Positions, Operations, Performance (with attribution by position, sector, agent), Risk and constraints.
- Risk constraints **modifiable immediately** with confirmation, reason and history.
- Actions: approve/reject orders, close or reduce position, modify stop and target (with `dry_run` preview and confirmation), ask an agent (opens `/ufficio/<agent>` on ticker topic).
- Charts: equity curve and benchmark with TradingView lightweight-charts (already in project, Terminal Legend style); allocation with a simple readable chart (horizontal bars with threshold, no decorative pies). Follow the `dataviz` skill.
- Standard financial colors for P&L; tabular numbers; Risk Gate visible where there are orders.

## Impeccable flow

1. `.claude/skills/impeccable/scripts/impeccable context --target frontend/src` once, then `reference/new-work.md`; Portfolio surface brief with `impeccable surface-brief write`.
2. Read `reference/craft-floor.md` before every UI change.
3. Build overview, tabs, actions, confirmation dialogs and all brief states, desktop and 390 px.
4. Verify: first-viewport desktop and 390 px, `impeccable detect`, Playwright screenshots, finish review, `/impeccable critique`, `/impeccable audit` and `DESIGN.md` update. If subagents don't respond, inline evaluations per rubric.

## Backend dependencies

Another session implements endpoints, commands, events and dev scenario of backend handoff. Until they arrive: use existing reads (`portfolio`, `orders`, `trades`, `equity_history`, `bars`, `approve_order`, `reject_order`) and put the rest behind typed adapters **with exactly the contract names** (no invented variants). Missing data → "unavailable" state naming the endpoint; no fake data in production. Possible dev fixtures only behind a dev server env variable, like `COCKPIT_OFFICE_FIXTURES`.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; `graphify update .` after changes.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not touch `runtime/`, `storage/`, `execution/`, `scripts/`, `config/`: the other session does it.
- Do not commit `data/*.db*`, `.serena/`, `frontend/tsconfig.tsbuildinfo`.
- Annotate in `.scratch/cockpit/wiki-notes-portfolio-frontend.md` what to register in the wiki and which adapters await the backend.
