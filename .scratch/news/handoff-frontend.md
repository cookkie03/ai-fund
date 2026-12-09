# Handoff: News page (frontend, Impeccable, code-led)

Repo `/home/luca/trading-agent`. Start from the page branch **`notizie-frontend`** (created from `main`: shell, Terminal, Office, Portfolio and ticker page in Legend style) in your own worktree. Reply in English, concise, action before explanation. At the end of the work: commit on your worktree branch; the merge into `notizie-frontend` and the PR to `main` are done by the main session.

## To read first

`.scratch/news/brief.md` (Luca's decisions), **`.scratch/news/handoff-backend.md` (binding JSON contract)**, `PRODUCT.md`, `DESIGN.md`, `docs/frontend.md`, `.impeccable/design.json`, `.impeccable/surfaces/` (briefs of the pages already built), the code of `frontend/src/shell/` (`nav.ts`, `App.tsx`), `frontend/src/features/office/` and `frontend/src/features/dossier/` (model for adapters, honest sources and commands).

## What to build

Page **`/notizie`** (flag it as built in `nav.ts`):

1. **Stream** on the left/center, dense like a professional news terminal: time, source and provider, headline, tickers as labels, usage marks (read, cited, forwarded by the agents), new items arriving live (`news.ingested`) without breaking the reading (bar «N new»). Filters: scope (all, portfolio, watchlist), ticker, theme, source, provider, text search; filters in the URL. Infinite pagination with `next_before`.
2. **Reader** on the right: headline, source, date, tickers (links to `/ticker/:symbol` and the Terminal), summary or text, link to the original; **agent usage** section (`usage_detail`: who, when, read/cited/forwarded, links to the cycle and the chat in `/ufficio/:agent`); **Forward** action with agent or ticker choice (ticker → ticker agent), mandatory note, preview of what will arrive in the chat; outcome and message in the usage history.
3. **Calendar** macro and earnings (`/v1/read/calendar`): coming days, importance, actual/forecast/previous, highlight for portfolio and watchlist tickers. Choose the placement yourself (column, tab or strip), justifying it in the surface brief.
4. **Sources**: panel or sheet with the source status (`news_sources`: ok, error with reason, unavailable), add and remove an RSS feed, enable/disable, refresh now.
5. **Links**: from the ticker page and the Terminal, «News on this ticker» leads to `/notizie?ticker=SYM`.
6. **Phone 390 px**: full-screen stream, reader as a page or sheet, filters in a sheet, calendar as a tab.

## Environment

Headless Linux PC (`192.168.68.107`, user `luca`); Luca uses a MacBook and wants the full Impeccable experience (`IMPECCABLE_QUESTION_FORCE=1`). Ports: synthetic Runtime **8775** (`uv run python scripts/dev_cockpit_server.py --port 8775 --db data/dev-cockpit-notizie-fe.db`), Vite **5181** (`COCKPIT_PORT=5181 COCKPIT_RUNTIME_URL=http://127.0.0.1:8775 npx vite`); check with `ss -ltn`. A Vite 403 on the font with `node_modules` symlinked from outside is harmless. Commands for Luca on the Mac:

```bash
ssh -N -L 5181:127.0.0.1:5181 luca@192.168.68.107
```
```bash
open http://127.0.0.1:5181/notizie
```

## Decisions already made

Mode **Operate**, build **code-led**, world **Legend**: extend `DESIGN.md`, no new direction. References: professional news terminals (density, time and source always visible), readers like Reeder for text readability, Linear for filters and lists. No LLM summary in the page. Forwarding is a colleague's opinion, not an order.

## Impeccable flow

`impeccable context --target frontend/src` once, `reference/new-work.md`, surface brief for News, `reference/craft-floor.md` before every UI change; build with all the states (loading, no news for the filter, new items arriving, item without text, item never used, forward succeeded and rejected, source in error, OpenBB unavailable, empty calendar, Runtime unreachable, endpoint not yet exposed), desktop and 390 px; verify with first-viewport, `impeccable detect`, Playwright, finish review, critique, audit and update of `DESIGN.md`. The Sonnet and Haiku subagents returned «model not found» in the last session: if it happens, evaluate inline according to the rubrics and say so in the report.

## Dependencies

The backend arrives from another session on the branch `notizie-frontend`. Until it exists: typed adapters **with exactly the contract names**, «not available» states that name the endpoint, no fake data in production; fixtures only behind `COCKPIT_NEWS_FIXTURES` (like the others in `vite.config.ts`), with simulated SSE events for the arriving news. If `assistente-frontend` is merged to `main` while you work, you do not need to bring it in: the main session handles the merge; touch the shell only for the route and links.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; `graphify update .` after changes. Serena for the code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- `claude -p` delegations: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not touch `runtime/`, `storage/`, `workflows/`, `tools/`, `execution/`, `scripts/`, `config/`, `prompts/`, `data/`.
- Do not commit `data/*.db*`, `.serena/`, `frontend/tsconfig.tsbuildinfo`.
- Checks: `npx tsc -b --noEmit` and `npm run build` in `frontend/`.
- Note in `.scratch/news/wiki-notes-frontend.md` what to record in the wiki and which adapters are waiting for the backend.
