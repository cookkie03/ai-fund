# Wiki Notes: News Environment and Calendar (Backend)

## Summary of the changes introduced
- **Tables added**:
  - `news_sources`: source management (Alpaca, RSS, OpenBB) with status (`ok`, `error`, `unavailable`), enablement and last fetch timestamp.
  - `news`: extended with `url`, `source_id`, `provider`, `published_ts`, `fetched_ts`, `tickers_json`, `themes_json`, `image_url`, `has_full_text`.
  - `news_usage`: granular usage trace per news item (`read` from the agent tools, `cited` in citations/dossier, `forwarded` for Luca's forwards).
  - `calendar_events`: unified macro and earnings calendar with importance, date/time, actual, forecast, previous.
- **Providers & Ingestion**:
  - Periodic ingestion as a Runtime job (`NewsIngestionJob`, every 15 min).
  - Robust RSS/Atom parser based on `httpx` and `xml.etree.ElementTree` (timeout, size limit, only http/s).
  - OpenBB adapter integrated with unavailability handling (`unavailable`).
  - Alpaca pagination beyond the 50 news items.
- **Agent Tools**:
  - `news_by_ticker`, `news_by_theme`, `news_search`, `economic_calendar`, `earnings_calendar`.
  - Registered for PM, Market, Fundamental, Sentiment, Technical, Risk.
- **Commands for Luca**:
  - `forward_news`, `add_news_source`, `set_news_source_enabled`, `remove_news_source`, `refresh_news` with Idempotency-Key and X-Actor support.
- **SSE events**:
  - `news.ingested`, `news.used`, `news.source`.

## Sections to record in the Wiki
- `system/interface/frontend-module.md`: insert the read contracts (`/v1/read/news`, `/v1/read/news_item`, `/v1/read/news_sources`, `/v1/read/calendar`) and the commands for source management and news forwarding.
- `system/foundation/database-schema.md`: document the `news_sources`, `news`, `news_usage`, `calendar_events` tables and migration 009.
