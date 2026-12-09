# News — frontend notes for the wiki

Branch: `claude/notizie-frontend-ui-a38556` (from `notizie-frontend`). Only `frontend/`, `DESIGN.md`, these notes.

## What is there

- **`/notizie`** (`frontend/src/pages/notizie/`): live filterable Stream + Reader (News | Calendar) on desktop; on phone Stream/Calendar tabs, filters in a bottom sheet, reader as a pushed page with back.
- **Filters in the URL**: `scope` (all|portfolio|watchlist), `ticker`, `theme`, `source_id`, `provider`, `q`, `id` (selected news item). `/notizie?ticker=SYM` is the deep link used by the Ticker sheet (header, "News on SYM") and Terminal (newspaper icon next to the symbol).
- **Stream**: cursor-based infinite scroll (`next_before`), day headers, ↑/↓ and j/k, usage marks (reads/citations/forwards) per row. New news items do not shift the reading: they wait behind "N new news items".
- **Reader**: meta, headline, tickers (links to sheet and chart), **Forward**, "Open on host", honest body (full text / summary only / title only), usage trace with links to cycle and chat.
- **Forwarding**: Forward opens a menu (Ticker agents, then Office). The choice opens `/ufficio/<agent>?chat=…&news=ID[&fwd=SYM]` with the news item attached to the composer; the note is the message (mandatory) and Send sends `forward_news`. Ticker without an agent → Portfolio Manager. Changes in `pages/ufficio/conversation.tsx` (Composer).
- **Calendar**: macro + earnings 7 days, All/Macro/Earnings filter, importance bars, events on positions and watchlist highlighted.
- **Sources**: side sheet with per-source status (Active / Error verbatim / Disabled / Not available), toggle, Refresh, two-step Remove (RSS), Refresh all, adding an RSS/Atom feed with http(s) validation.
- **Live**: SSE `news.ingested` (invalidates head and sources), `news.used` (updates the counts in place and invalidates the detail), `news.source` (invalidates sources).

## Adapters waiting for the backend

All in `frontend/src/features/news/api.ts` + `lib/runtime/types.ts`, exact names from `handoff-backend.md`. As long as the Runtime returns 404 ("Read endpoint 'x' not found" / "Command 'x' not found") the UI shows a "not yet exposed" state that names the endpoint.

| Type | Endpoint | Where it appears |
|---|---|---|
| read | `GET /v1/read/news` (filters + `before`, `limit`) | Stream |
| read | `GET /v1/read/news_item?id=` | Reader + usage trace |
| read | `GET /v1/read/news_sources` | Sources, problem count, Source filter options |
| read | `GET /v1/read/calendar?from&to[&kind]` | Calendar + 48 h badge |
| command | `forward_news {news_id, to:{agent}|{ticker}, note}` | Office composer |
| command | `add_news_source {provider:"rss", name, url}` | Sources |
| command | `set_news_source_enabled {source_id, enabled}` | Sources |
| command | `remove_news_source {source_id}` | Sources |
| command | `refresh_news {source_id \| null}` | Sources |
| SSE | `news.ingested`, `news.used`, `news.source` | live invalidations |

Commands with `Idempotency-Key` and `X-Actor` like the others; rejections (`ok:false, reasons`) are shown verbatim where they arise.

## Development fixtures

`COCKPIT_NEWS_FIXTURES=1` (Vite dev server only, `frontend/dev/news-fixtures.ts`): 84 synthetic news items, 5 sources, week calendar, ingest every 25 s and `news.used` 9 s later via `/v1/dev/news-events`. Header with the **Sample data** tag. Cookie `news_fixture` for the states: `empty`, `nocal`, `missing` (404 on everything), `down` (502), `refuse` (rejected commands). Absent from the production build.

## Design

New sections in `DESIGN.md`: News layout, Wire row, Usage mark, Usage trace, Forward menu and news attachment, Body honesty, Calendar row, Sources sheet. Surface brief: `.impeccable/surfaces/frontend-src-pages-notizie.md`.
