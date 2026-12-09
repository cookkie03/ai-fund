# Handoff: two-level Office and ticker page (Impeccable, code-led)

Repo `/home/luca/trading-agent`, starting branch `feat/cockpit-frontend` (shell, Terminal and Office in Legend style). Reply in English, concise, action before explanation. At the end of the work: commit on your branch, not on `feat/cockpit-frontend` (the merge is decided by Luca).

## To read first

`.scratch/ticker-agents/brief.md` (Luca's decisions), **`.scratch/ticker-agents/handoff-backend.md` (binding JSON contract)**, `PRODUCT.md`, `docs/frontend.md`, `DESIGN.md`, `.impeccable/design.json`, `.scratch/cockpit/brief-office.md`, the code of `frontend/src/pages/ufficio/` and `frontend/src/features/office/` (model for adapters and honest sources).

## What to build

1. **Redesigned two-level Office.**
   - Overview: the **core team** (PM and specialists) and the **ticker agents desk** (one per ticker: ticker, status, direction and conviction, proposal status, today's cost, last activity). The hierarchy PM → ticker agents → specialists is read from composition, not from a decorative graph. The desk must handle 3 to 40 tickers (dense list with filters: under analysis, waiting for PM, in portfolio, inactive).
   - **Proposals awaiting PM** highlighted (ticker, direction, conviction, sizing, R:R, how long waiting). Luca can decide instead of the PM (`decide_proposal` with `confirm:true`, same path and Risk Gate).
   - Agent view: for a ticker agent, show its chat, tools and a strong link to the dossier `/ticker/:symbol`; for the PM, also the proposals queue.
   - Keep everything that works today (multiple chats per agent, expandable tools, write, assign tasks, costs and tokens).

2. **Page `/ticker/:symbol`: the ticker card.** Professional dossier, always updated, referenced by the agents:
   - header: ticker, name, sector, price, position (if invested), card status, ticker agent with its status;
   - thesis (direction, conviction, pro and con, catalysts with date, next check);
   - operational proposal and Risk Gate verdict with the rules;
   - analysis of each specialist with author, date, confidence; old or outdated facts recede visually but remain readable;
   - decision history, lessons from past trades, version history;
   - Luca's notes with composer (`add_dossier_note`), visibly signed;
   - links: chart in Terminal, ticker chat in Office, position in Portfolio.
   Accessible from everywhere: watchlist and Terminal header, Portfolio positions (when joined), ticker topics in Office, shell search if it exists. Phone 390 px: stacked sections with index.

## Environment

Headless Linux PC (`192.168.68.107`, user `luca`); Luca uses a MacBook and wants the full Impeccable experience (`IMPECCABLE_QUESTION_FORCE=1`). Ports: synthetic Runtime **8771** (`uv run python scripts/dev_cockpit_server.py --port 8771 --db data/dev-cockpit-ticker-fe.db`), Vite **5179** (`COCKPIT_PORT=5179 COCKPIT_RUNTIME_URL=http://127.0.0.1:8771 npx vite`); check with `ss -ltn`. Luca's commands on the Mac:

```bash
ssh -N -L 5179:127.0.0.1:5179 luca@192.168.68.107
```
```bash
open http://127.0.0.1:5179/ufficio
```

## Decisions already made

Mode **Operate**, build **code-led**, world **Legend**: extend `DESIGN.md`, no new direction. References: Office like Linear, Slack and the Claude app; ticker card like a professional research page (density of an analyst report, readability of Linear). The ticker proposes, the PM decides, the Risk Gate is sovereign.

## Impeccable flow

`impeccable context --target frontend/src` once, `reference/new-work.md`, surface brief for revised Office and ticker page, `reference/craft-floor.md` before every UI change; build with all states (loading, empty card, no ticker agent, old facts, proposal rejected by Risk Gate, Halt, Runtime unreachable), desktop and 390 px; verify with first-viewport, `impeccable detect`, Playwright, finish review, critique, audit and updating `DESIGN.md`. If subagents don't respond, inline evaluations per rubric and report it in the report.

## Dependencies

The backend arrives from another session (branch `ticker-agents-backend`). Until it's there: typed adapters **with exactly the contract names**, "not available" states naming the endpoint, no fake data in production; fixtures only behind a dev server variable (like `COCKPIT_OFFICE_FIXTURES`). In parallel another session builds the Portfolio (branch `portafoglio-frontend`): touch the shell only to add the route and links, so the merge stays simple.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; `graphify update .` after changes. Serena for the code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not touch `runtime/`, `storage/`, `workflows/`, `tools/`, `execution/`, `scripts/`, `config/`.
- Do not commit `data/*.db*`, `.serena/`, `frontend/tsconfig.tsbuildinfo`.
- Annotate in `.scratch/ticker-agents/wiki-notes-frontend.md` what to register in the wiki and which adapters await the backend.
