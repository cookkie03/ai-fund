# Handoff: Runtime News environment (backend)

Repo `/home/luca/trading-agent`, branch **`notizie-frontend`** (the page branch, already created from `main` and pushed). Reply in English, concise, action before explanation. At the end of the work: green tests, clean ruff, `graphify update .`, commit and push to `notizie-frontend`. Do not open the PR and do not merge to `main`: the main session does that after the frontend.

**When to start and where:** the Bridge backend (branch `assistente-frontend`) touches the same Runtime files (`runtime/commands.py`, `runtime/queries.py`, `runtime/core.py`, `storage/office_db.py`, development scenario). If `assistente-frontend` is already merged to `main`, bring `notizie-frontend` up to date with `main` (`git merge origin/main`) before starting. Otherwise work anyway, but keep the changes to those files small and localized and flag the possible conflict points in the report. If the main checkout is busy with another session, work in your own worktree on `notizie-frontend`. Do not touch `frontend/`: another session does that in parallel, with the contract below.

## Goal

Make news a **Runtime environment** shared by agents and cockpit (read `.scratch/news/brief.md` first): ingestion from all sources into SQLite, reads for the page, agent tools that read from the same archive, usage trace per news item, Luca's forwarding to the agents, macro and earnings calendar.

## To read

- Wiki (`/home/luca/trading-agent-wiki/wiki/`): `system/interface/frontend-module.md`, `system/foundation/decision-log.md`, pages on data sources and on the Sentiment Analyst (`grep -ril news wiki/system`).
- Repo: `AGENTS.md`, `docs/architecture.md` («News and sentiment desk — 2026-11-02»), `docs/adr/0003-single-writer-event-driven-runtime.md`, `docs/dashboard.md`, `docs/storage.md`, `data/providers/alpaca_news.py`, `data/providers/openbb.py`, `data/refresh.py`, `storage/office_db.py` (`news` table), `storage/retention.py` (`compact_news`), `tools/environment.py` (`news_by_ticker`, `news_by_theme`), `tools/schemas.py`, `runtime/jobs.py`, `runtime/scheduler.py`, `prompts/sentiment_analyst.md`, `config/office.toml`.

**Step 0:** survey what exists (providers, `news` table, retention, cache in `data/refresh.py`, tools) and start again from there instead of duplicating. Report what you found.

## What to build

1. **Sources** (`news_sources` table, configurable via commands, defaults in `config/office.toml`):
   - `alpaca`: as today, with pagination beyond the first 50.
   - `rss`: feeds added by Luca (URL, name). Robust parser (RSS 2.0 and Atom), timeout, size limit, no content execution, only `http(s)`. Use a library already present or `feedparser` as a justified optional dependency.
   - `openbb`: company and world news (`obb.news.company`, `obb.news.world`) via the `openbb` extra already in `pyproject.toml`; if the extra is not installed or the key is missing, the source is `unavailable` with the reason, without breaking the others.
   - **Calendar**: macro (`obb.economy.calendar` or a justified alternative) and earnings (`obb.equity.calendar.earnings`, or Alpaca/Yahoo if more reliable), in a `calendar_events` table.
2. **Ingestion** as a Runtime job (existing scheduler): each source with configurable cadence (default 15 min during the session, 60 outside), dedupe by normalized URL or title+source hash, tickers associated **deterministically** (symbols given by the provider, cashtags, portfolio and watchlist company names), themes from the provider when they exist. No LLM call. Per-source errors recorded (`last_error`) without stopping the others. Existing retention (`compact_news`) unchanged.
3. **Agent tools**: `news_by_ticker` and `news_by_theme` read from the archive (all sources, with each news item's `id` in the result); new `news_search {q, ticker, since, limit}`, `economic_calendar {from, to}`, `earnings_calendar {from, to, tickers}`. Roles that receive them: as today plus the calendar to PM, Market and Fundamental (justify the choices). Update the affected prompts with one line each.
4. **Usage trace** (`news_usage` table): `read` when a news item appears in the result of an agent tool (with `cycle_id`, `chat_id`, `tool_call_id`), `cited` when an agent cites it by `id` in a message or in a fact of the ticker sheet (add the optional `news_ids` field where it makes sense), `forwarded` for Luca's forwards.
5. **Commands for Luca** (`Idempotency-Key`, `X-Actor`, envelope `{ok, data, reasons}`):
   - `forward_news {news_id, to: {agent: str} | {ticker: str}, note: str}`: writes into the recipient's chat (for `ticker`, the `ticker:<SYM>` agent in the ticker topic; if the ticker agent does not exist yet, the PM in the ticker topic) a message from Luca with title, source, link and note; for the PM it follows the current `Say` rule (Scheduled task). Records `forwarded`.
   - `add_news_source {provider: "rss", name, url}`, `set_news_source_enabled {source_id, enabled}`, `remove_news_source {source_id}`, `refresh_news {source_id: int|null}`.
6. **SSE events** (on commit): `news.ingested {source_id, count}`, `news.used {news_id, agent, kind}`, `news.source {source}`.

## Contract (binding: the frontend uses exactly these names)

If you change it, update this file and `docs/dashboard.md` in the same commit and write it in the report. ISO UTC timestamps.

```
NewsItem = {id, headline, summary|null, url|null, source, provider: "alpaca"|"rss"|"openbb",
            published_ts, fetched_ts, tickers: [str], themes: [str], image_url|null, has_full_text,
            in_portfolio, in_watchlist, usage: {reads, citations, forwards}}
```

- `GET /v1/read/news?ticker=&theme=&source_id=&provider=&scope=all|portfolio|watchlist&q=&before=&limit=` → `{items: [NewsItem], next_before: str|null}` from the most recent (default `limit` 50; `before` = `published_ts` or opaque cursor).
- `GET /v1/read/news_item?id=` → `NewsItem & {full_text|null, usage_detail: [{agent, kind: "read"|"cited"|"forwarded", ts, cycle_id|null, chat_id|null, topic|null, note|null}]}`.
- `GET /v1/read/news_sources` → `[{id, provider, name, url|null, enabled, status: "ok"|"error"|"unavailable", last_fetch_ts|null, last_error|null, items_24h}]`.
- `GET /v1/read/calendar?from=&to=&kind=macro|earnings` → `[{id, kind: "macro"|"earnings", ts, title, country|null, ticker|null, importance: "low"|"medium"|"high"|null, actual|null, forecast|null, previous|null, source, in_portfolio, in_watchlist}]` sorted by `ts`.

## Development scenario

Extend `scripts/dev_cockpit_scenario.py` / `dev_cockpit_server.py`: 60–100 news items from all three providers on portfolio, watchlist and other tickers; 4–5 sources (one RSS in error, OpenBB `unavailable` if the extra is missing); usage trace with reads, citations and one forward; calendar with a week of macro and earnings events. No network in the scenario. Never used in production.

## Verification

Test-first (skill `tdd`), simulated providers: ingestion and dedupe across sources; Alpaca pagination; malformed RSS, timeout and non-`http(s)` schema rejected; OpenBB absent → `unavailable` without breaking the others; ticker association; agent tools from the archive with `id`; `news_usage` for `read`, `cited`, `forwarded`; `forward_news` to an agent, to a ticker with and without a ticker agent, to the PM (Scheduled task); source commands; events only on commit; idempotency. Then a real read-only read of a public RSS feed and of Alpaca news if the keys are there, and HTTP/SSE smoke on the development server (port **8776**, `--db data/dev-cockpit-notizie-be.db`).

## Documentation

`docs/dashboard.md` (endpoints, commands, events), `docs/architecture.md` (updated news section), `docs/storage.md` (new tables). Note in `.scratch/news/wiki-notes-backend.md` what to record in the wiki (the main session writes it).

## Out of scope

`frontend/`, LLM summaries or scores, social, full-text scraping, notifications.

## Operational notes

- graphify: `graphify query "<question>"` before reading the sources; Serena for the code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- `claude -p` delegations: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not commit `data/*.db*`, `nohup.out`, `.serena/`, `graphify-out/` (except the graph if already tracked), `frontend/tsconfig.tsbuildinfo`, keys or `.env`.
- Commands: `.venv/bin/python -m pytest -q -p no:cacheprovider`, `.venv/bin/ruff check .`.
