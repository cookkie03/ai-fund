# SQLite MVP persistence

**Status: local implementation and verification as of 2026-10-31.** This module is the minimum foundation for a single Python service with coordinated writes.

## Startup and inspection

No database server or credential is needed. The gateway creates the file and applies migrations when opened:

```python
from decimal import Decimal
from datetime import datetime, timezone
from storage import Observation, SQLiteDatabase

with SQLiteDatabase("data/trading.sqlite") as database:
    database.observations.save(
        Observation(
            source="vendor-a",
            external_id="quote-AAPL-2026-10-31T20:00:00Z",
            symbol="AAPL",
            metric="close",
            value=Decimal("189.01"),
            observed_at=datetime.now(timezone.utc),
            publication_date=datetime.now(timezone.utc),
            reference_date=datetime.now(timezone.utc),
            raw_payload='{"close":"189.01"}',
        )
    )
```

To inspect the file without modifying it:

```bash
sqlite3 data/trading.sqlite '.schema'
sqlite3 data/trading.sqlite 'select source, external_id, symbol, metric, value from observations;'
```

## Current contract

- `Observation` stores value as text to not lose `Decimal` digits, timestamps normalized in UTC, `publication_date` and `reference_date`, raw payload and vendor record identifier.
- `(source, external_id)` is the deduplication key. `save()` returns `True` when it inserts and `False` when the record already exists; a repetition does not silently update already persisted data.
- `SQLiteDatabase.transaction()` makes a sequence of writes atomic. Queries stay in the repository, not in callers.
- The schema is versioned via `PRAGMA user_version`; migrations are applied at opening.
- `PriceBar` is the normalized OHLCV record: `symbol`, `interval`, timestamp, `Decimal` values, `source`, `collected_at`, double date and raw payload. `MarketDataRepository` saves idempotently on key `(symbol, interval, timestamp, source)` and reads full history or windows `[start, end)` ordered by timestamp. Price acquisition goes through OpenBB (`data.providers.openbb`); there are no direct Yahoo adapters.
- Migration `002_create_price_bars` adds the table and the read index.
- `scripts/ingest_market_data.py` is a guided runner for OpenBB: adapts `data.models.PriceBar` to the storage record and reports inserts and duplicates per symbol. `reference_date` uses the bar timestamp; `publication_date` uses the date provided by the provider or `collected_at`. Network and credentials are opt-in; module tests use a fake provider.
- `indicator_values` stores materialized derivatives with parameters, final bar watermark, formula version and state; the composite key makes the worker idempotent. `outbox_events` connects raw persistence to the worker with deduplicated `event_key`, claim, retry and processed status.
- `analysis.indicator_worker` consumes `price_bar.committed` events, materializes SMA v1 and offers `rebuild_sma()` from raw. In development the outbox can be drained with `uv run --env-file .env python -m scripts.materialize_indicators --database data/trading-agent.db --window 20`.
- `analysis.indicators` also exposes EMA, Wilder RSI, MACD, Wilder ATR and classic Pivot Points as parameterizable pure functions. Available for tests and subsequent capabilities, but not yet persisted by the worker: materialization remains SMA-only until the MVP strategy closes parameters and formula versions.
- `SQLiteDashboardReadModel.sma(symbol, window, interval)` reads only `ready` values from `indicator_values`; it no longer calculates on the fly. If the worker has not materialized the data, it returns `()`.

## Populating the database with OpenBB

The synchronous runner saves normalized OHLCV bars into the SQLite database and can be re-run without duplicating rows:

```bash
uv run python scripts/ingest_market_data.py AAPL \
  --start 2026-01-01T00:00:00+00:00 \
  --end 2026-11-01T00:00:00+00:00 \
  --database data/trading-agent.db
```

The command uses OpenBB with `yfinance` as default provider. `source`, `collected_at`, `reference_date`, `publication_date` and `raw_payload` are stored. Freshness is not interpreted as live data: for now it is represented by collection time.

## Boundaries and PostgreSQL/TimescaleDB path

SQLite is adequate for the MVP perimeter: a single host and a coordinated writer, without starting a separate service. It is not a promise for multiple concurrent writers, high-volume ingestion or production time-series retention. If the workload exceeds these thresholds, the next step is a PostgreSQL adapter with reviewed SQL migrations; TimescaleDB may add hypertable and time-series policies on the PostgreSQL side. It is not enough to change a URL and SQLite does not implement TimescaleDB.

The package contains no vendor calls, cache, LLM logic or order execution. The `Observation` model is intentionally neutral and does not replace financial contracts that will be aligned with the vendor chat.

## Settings and Secrets persistence

- **Settings and versioned Prompts**: stored in dedicated tables (`settings_versions`, `prompt_versions`) with tracking of author, reason and timestamp.
- **Online backup**: managed through the SQLite backup API in `data/backups/` with metadata registered in `backup_records` and automatic rotation.
- **Secrets**: stored in `secrets.env` next to the DB (same Docker volume, outside the repository) protected with strict `0600` permissions and atomic writing, completely isolated from the database and logs.

## News and Calendar new tables (Migration 009)
- `news_sources`: manages external sources (provider `alpaca`, `rss`, `openbb`), URL, status (`ok`, `error`, `unavailable`), `last_error` and `last_fetch_ts`.
- `news`: stores news articles with headline, summary, full_text, `url` (unique), `source_id`, `provider`, `published_ts`, `tickers_json`, `themes_json`, `image_url` and `has_full_text`.
- `news_usage`: records news usage trace by agents or Luca (`read`, `cited`, `forwarded`), with `cycle_id`, `chat_id`, `tool_call_id` and `note`.
- `calendar_events`: unified calendar for macro and earnings events (`kind`), with timestamp, title, country, ticker, importance, actual, forecast, previous and source.
