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
| Backup by hand | Private files, one per request, never deleted by the program | `test_integrity.py::test_backups_made_by_hand…` |
| Automatic backup | A set restores accounts, saved keys and databases together | `test_backup_sets.py::test_a_set_restores…` |
| Automatic backup | Copies thin out over 500 simulated days; the newest one and files made by hand always stay | `test_backup_sets.py::test_a_year_of_copies…`, `::test_the_newest_copy…`, `::test_thinning_never_touches…` |
| Automatic backup | A damaged database, a wrong key, a missing database or a full disk refuse the new copy and keep the old ones | `test_backup_sets.py::test_a_bad_copy_is_refused…` |
| Automatic backup | A failure reaches the inbox once and is tried again after an hour | `test_backup_loop.py::test_a_failed_copy_reaches_the_inbox…` |
| Round trip | Vendor bars reach `/v1/read/bars` and survive a restart with the vendor down | `test_vendor_to_api.py::test_bars_reach_the_read_api…` |


## Gaps

| Gap | Effect |
|---|---|
| `/v1/read/bars` does not say that its bars are stale | The chart shows old prices as if they were current |
| An empty vendor answer over expired data returns the old rows as fresh (`data/cache.py`) | A vendor that stops covering a symbol goes unnoticed |
| 1h bars are requested once a day; Yahoo's intraday times are stored as UTC but are New York times | See [alerts-and-atr-calibration.md](research/alerts-and-atr-calibration.md) and #27 |
| The backup button in the cockpit copies only that account's database | For a full set, use the automatic copies |
| Copies on the same disk as the data | A broken disk takes both: set `AI_FUND_BACKUP_DIR` to another disk |
| Futures and options are not stored | There is no derivatives path to verify |
| The page rendered by the cockpit is not covered | The round trip stops at the API |

## Automatic backups

The engine copies everything when it starts and then every 6 hours, also when an account is stopped or halted. The rhythm is the `KEEP` table in `storage/backup_sets.py`:

| One copy every | Kept for |
|---|---|
| 6 hours | 2 days |
| day | 2 weeks |
| week | 2 months |
| 30 days | 1 year |

- After a year there are about 40 sets. Each is as large as all the databases together, so check the space: 40 × 500 MB is 20 GB. A copy is refused if it would leave less free space than its own size.
- They go to `backups/` in the data directory, or to the folder in `AI_FUND_BACKUP_DIR`. In Docker, that folder must also be mounted in the container:

  ```yaml
      environment:
        AI_FUND_BACKUP_DIR: /backups
      volumes:
        - /path/on/debian:/backups
  ```

- **A set contains `master.key`: whoever can read it can read the saved broker and LLM keys.** Files are readable only by their owner; keep the folder off shared or synced storage unless it is encrypted.
- To keep a set forever, copy it under any other name. Only folders named exactly `auto_<date>T<time>Z` are ever deleted.

## Restoring a set

A set is a folder like `auto_20261222T120000Z` with `control.db`, `master.key`, one `<account id>.db` per account and `manifest.json`, which says where each file came from. Restore all of it: the keys in `control.db` open only with their own `master.key`.

1. Stop the engine: it must not have the databases open.
2. Copy the whole data directory somewhere else, damaged or not.
3. Put every file back in its place. In Docker, run this in a container with the same volumes:

   ```bash
   python3 - /backups/auto_20261222T120000Z <<'PY'
   import json, pathlib, shutil, sys
   copy = pathlib.Path(sys.argv[1])
   for name, original in json.loads((copy / "manifest.json").read_text()).items():
       pathlib.Path(original).parent.mkdir(parents=True, exist_ok=True)
       for leftover in ("-wal", "-shm"):  # never leave these next to a restored database
           pathlib.Path(original + leftover).unlink(missing_ok=True)
       shutil.copy(copy / name, original)
       print("restored", original)
   PY
   ```

4. Start the engine. It applies newer migrations, then realigns orders with the broker.

To restore only one account from a copy made by hand, do steps 1 and 2, delete that account's `-wal` and `-shm` files, and copy `backup_<date>.db` over its database.

Not run here: a restore of the real data. On Luca's machine, try it first in a temporary folder: edit the paths in a copy of `manifest.json`, run step 3, then compare `SELECT COUNT(*)` of `orders`, `trades` and `events` with the live database.
