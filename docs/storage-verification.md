# Storage verification

Status: 2026-12-22, issue #16. What the tests prove about the office database and the path vendor → cache → database → API, and what they do not. Description of the storage: [storage.md](storage.md).

Run everything offline, on temporary databases:

```bash
uv run pytest tests/storage tests/data/test_cache.py tests/data/test_vendor_to_api.py tests/runtime/test_command_atomicity.py
```

## Verified

| Area | Behavior | Test |
|---|---|---|
| Migrations | A new database gets every migration, and opening it again changes nothing | `test_office_db.py::test_migrations_and_pragmas` |
| Migrations | A database at any old version (1 to 13) upgrades to the same tables and columns as a new one and keeps its order, event and trade | `test_integrity.py::test_upgrade_from_every_old_version…` |
| Migrations | Duplicate news are removed and the old cycle outcome is renamed | `test_integrity.py::test_upgrade_removes_duplicate_news…` |
| Migrations | A migration that fails halfway leaves the previous version intact | `test_integrity.py::test_failed_migration…` |
| Foreign keys | Orphans are refused, an order with a trade cannot be deleted, events follow their order | `test_integrity.py::test_foreign_keys…` |
| Transactions | An error inside a nested transaction undoes everything and publishes no event | `test_integrity.py::test_error_in_a_nested_transaction…` |
| Transactions | A command and its events are saved together | `test_command_atomicity.py` |
| Concurrency | Threads sharing the connection do not read each other's results | `test_office_db.py::test_concurrent_writers…` |
| Restart | A process killed inside a transaction loses only that transaction | `test_integrity.py::test_process_killed…` |
| Deduplication | The same bars twice stay one row each; a corrected bar replaces the old one | `test_vendor_to_api.py::test_repeated_ingest…` |
| Origin and freshness | Each row keeps its source and fetch time; expired data is fetched again | `test_cache.py` |
| Vendor down | Stored data is served and marked stale; with nothing stored the error is raised | `test_cache.py::test_stale_fallback…`, `::test_re_raise…` |
| Empty answer | No data stays an empty list, distinct from an error | `test_vendor_to_api.py::test_an_empty_answer…` |
| Indicators | Calculated from the bars, never stored | `test_cache.py::test_indicators_not_stored` |
| Backup | A backup taken while the database is in use opens on a separate copy with the same data | `test_integrity.py::test_backup_taken_while_in_use…` |
| Backup | Two backups in the same second are two files; rotation also removes their records | `test_integrity.py::test_two_backups_in_a_row…` |
| Round trip | Vendor bars reach `/v1/read/bars` and survive a restart with the vendor down | `test_vendor_to_api.py::test_bars_reach_the_read_api…` |

The last backup row was a defect in both parts, fixed with this verification: two backups in the same second overwrote each other, and the list kept showing deleted files.

## Gaps

| Gap | Effect |
|---|---|
| `/v1/read/bars` does not say that its bars are stale | The chart shows old prices as if they were current |
| An empty vendor answer over expired data returns the old rows as fresh (`data/cache.py`) | A vendor that stops covering a symbol goes unnoticed |
| 1h bars are requested once a day; Yahoo's intraday times are stored as UTC but are New York times | See [alerts-and-atr-calibration.md](research/alerts-and-atr-calibration.md) and #27 |
| Backups cover each `office.db`, not `control.db` and `master.key` | Without those two files, accounts and saved keys must be entered again |
| Backups start only from the cockpit or CLI, and restoring is manual | No recent copy unless someone asks for one |
| Futures and options are not stored | There is no derivatives path to verify |
| The page rendered by the cockpit is not covered | The round trip stops at the API |

## Restoring a backup

1. Stop the engine: it must not have the database open.
2. Keep the damaged files: move `office.db`, `office.db-wal` and `office.db-shm` to another folder. A leftover `-wal` must never stay next to a restored file.
3. Copy `backups/backup_<date>.db` to `office.db` in the account's folder.
4. Check the copy: `sqlite3 office.db "PRAGMA integrity_check; PRAGMA foreign_key_check;"` must print only `ok`.
5. Start the engine. It applies any newer migration, then realigns orders with the broker.

Not run here: a restore of the real database. On Luca's machine, do it on a copy in a temporary folder (steps 3 and 4) and compare `SELECT COUNT(*)` of `orders`, `trades` and `events` with the live database.
