# Handoff: Runtime backend for the Terminal cockpit page

Repo `/home/luca/trading-agent`, starting branch `docs/agent-restart`. Reply in English, concise, action before explanation. At the end: green tests, clean ruff, `graphify update .`, commit and push (code and, if you touch decisions, wiki `/home/luca/trading-agent-wiki`).

## Why

The cockpit has six pages (`PRODUCT.md`, `docs/frontend.md`). The first to build is the Terminal (`.scratch/cockpit/brief-shell-terminal.md`). The frontend reads and writes the same agent environments via Runtime ("jack-of-all-trades colleague" idea). The Terminal lacks reads and writes that the Runtime doesn't expose today. Current API: `docs/dashboard.md`. Architecture: `docs/adr/0003-single-writer-event-driven-runtime.md`, `.scratch/core-runtime/spec.md`.

## What to do (test-first, skill `tdd`)

1. **OHLCV bars**: `GET /v1/read/bars?ticker=&timeframe=&start=&end=&limit=`. Same source and same cache as agent tools (`OHLCVInput`, `data/cache.py`); default timeframe `bar_timeframe` (1h). Format suitable for lightweight-charts: `{time (UTC epoch s), open, high, low, close, volume}`.
2. **Indicators**: `GET /v1/read/indicators?ticker=&timeframe=&names=ema20,rsi14,atr14&...`. Same definition as agent tools (`IndicatorsInput`), series aligned with bars. Indicators are calculated here, not in the browser (decision in `.scratch/cockpit/chart-library.md`).
3. **Chart annotations** (shared agent/Luca environment):
   - `chart_annotations` table: id, ticker, optional timeframe, `drawing_json` (`Drawing` format of `deepentropy/lightweight-charts-drawing`, points `{time, price}`), `author` (`user` or agent name), created/updated, status `active`/`struck`. No physical deletions: a removed annotation stays struck through with who and when;
   - commands `upsert_annotation` and `strike_annotation` (idempotent, `X-Actor`), read `GET /v1/read/annotations?ticker=&include_struck=`;
   - SSE events `annotation.created|updated|struck` in `events` table.
   - Agent tools on annotations are NOT part of this work (future versions): design the schema though so they can use it without migrations.
4. **Watchlist with author**: add `added_by` (`user` or agent) to watchlist and DTO; `add_watchlist`/`remove_watchlist` commands populate it from `X-Actor` or agent.
5. **Equity history**: `GET /v1/read/equity_history?from=&to=` from portfolio snapshots (will serve Portfolio; optional if costly).
6. **Dev server with fake data for frontend**: a documented script/entrypoint that starts `build_test_office` + `Runtime` on a local port with example bars and annotations, for cockpit development without broker or LLM (never used in production).
7. Update `docs/dashboard.md` (endpoints, events) and wiki if a decision changes.

## Out of scope

Bridge agent, tool call stream, agent tools on chart, CORS (frontend uses Vite proxy).

## Operational notes

- graphify: `graphify query "<question>"` before reading sources.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only model `my-combo`, never `free`.
- Do not commit `data/trading-agent.db*`, `nohup.out`, `.serena/`, `graphify-out/` (except graph if already tracked), `frontend/tsconfig.tsbuildinfo`.
- Work in a worktree: frontend is built in parallel in `frontend/` by another session; don't touch `frontend/`.
