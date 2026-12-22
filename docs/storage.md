# Storage

Everything the product persists is SQLite in the data directory (`/data` in the image; `./var` in local development, or `./data` for a local install that already has its databases there; resolved by `config/paths.py`). There is no database server. The DB is the single source of truth ([code-standards.md](code-standards.md)).

## Files

| File | Owner | Content |
|---|---|---|
| `<data_dir>/control.db` | `storage/auth.py`, `storage/control.py` | user and sessions; accounts, encrypted per-account secrets (`storage/control_secrets.py`) and LLM endpoints |
| `<data_dir>/master.key` | `storage/secret_crypto.py` | Fernet key generated on first use (0600); secrets are encrypted at rest with it and only their last 4 characters are ever returned |
| `<data_dir>/accounts/<id>/office.db` | `storage/office_db.py` | one office database per account, written only by that account's Runtime |
| `<db dir>/secrets.env` | `storage/secrets.py` | legacy single-account secret store (0600), read once by the first-boot migration (`storage/account_env.py`) |
| `backups/auto_<date>/` in the data directory, or in `AI_FUND_BACKUP_DIR` | `storage/backup_sets.py`, run by `runtime/backup_loop.py` | automatic sets of all the files above, fewer as they get older |
| `backups/` next to each office database | `storage/backup.py` | copies of that database made by hand, never deleted by the program |

## Office database

`OfficeDB` opens the file in WAL mode, applies pending migrations at startup and exposes `transaction()`; events committed with a transaction reach the event log only after commit. Its repository methods are grouped by aggregate in `storage/office/` (agents and chats, cycles and scheduled tasks, tickers and watchlist, orders and trades, versioned settings/prompts/limits, logs, news, Bridge).

- **Migrations** (`storage/migrations.py`) are append-only: an applied entry is never edited; a change is a new entry.
- **Timestamps** are ISO 8601 UTC with a `Z` suffix (`storage/timestamps.py`).
- **Versioned configuration**: settings, prompts and risk limits are stored as versions with author, reason and timestamp ([ADR 0006](adr/0006-versioned-configuration.md)).
- **Audit telemetry**: LLM calls, tool calls and CLI commands are written in batches by `RegistryWriter` (`storage/registry.py`); large payloads go to compressed blobs.
- **Retention**: `storage/retention.py` downsamples old bars and compacts news and LLM records (pure functions driven by the retention job).
- **News and calendar** (migration 010): `news_sources`, `news` (unique `url`), `news_usage` (`read`, `cited`, `forwarded`) and `calendar_events` (macro and earnings).

Market data cached by `data/cache.py` lives in per-kind tables of the same office database, with a `stale` flag and TTL per kind.

What is tested, the known gaps and how to restore a backup: [storage-verification.md](storage-verification.md).

## Limits

SQLite fits a single host with one writer per database. It is not meant for multiple concurrent writers or high-volume time-series ingestion; the next step in that case is a PostgreSQL adapter with reviewed migrations, not a URL change. Measurements and the conditions that would justify it: [research/sqlite-or-postgresql.md](research/sqlite-or-postgresql.md).
