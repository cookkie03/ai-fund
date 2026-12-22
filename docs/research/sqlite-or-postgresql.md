# SQLite or PostgreSQL for the office database

Status: 2026-12-22, issue #17. **Proposal, waiting for Luca's decision.** No data was migrated.

## Recommendation

Keep SQLite. We have one writer per account and few readers, and SQLite handled far more than that load with no errors. PostgreSQL would add a server to install, update and back up, and would remove a limit we have not reached.

pgvector is not needed now: nothing in the code creates or searches embeddings.

## Measurement

`scripts/benchmark_storage.py` creates an order update with its event (one commit) and a cockpit read (new connection, 300 bars, last 50 events). Data: 175,000 bars, 200,000 events. One writer and 4 readers, as threads of one Python process, like our engine.

Cloud container with 4 CPUs, both engines on the same disk, default durability settings:

| Load | | SQLite 3.55 | PostgreSQL 16 |
|---|---|---|---|
| Writer alone | commits per second | 6,488 | 1,738 |
| Normal day (20 writes/s, 4 readers) | write, p50 / p99 | 0.7 / 1.9 ms | 1.9 / 4.1 ms |
| | read, p50 / p99 | 1.6 / 29 ms | 9.2 / 14.5 ms |
| Everybody at full speed | commits per second | 535 | 466 |
| | reads per second | 73 | 355 |
| | read, p50 / p99 | 55 / 78 ms | 10 / 18 ms |

No errors and no "database is locked" in any run. An online SQLite backup took 0.08 s (35 MB).

What it shows:

- At a normal load both are fast enough that nobody would notice the difference.
- PostgreSQL is better at one thing: many reads while the writer never stops. Our writer waits most of the time.
- The numbers compare the two engines on one machine. A virtual disk can make commits look faster than on Luca's Debian machine, and each load ran for 6 seconds.

## Comparison

| | SQLite (today) | PostgreSQL |
|---|---|---|
| Writers | One at a time; our Runtime already guarantees one per account | Many |
| Operations | A file; nothing to run | A server, users, updates, monitoring |
| Backup and restore | Copy of one file, tested in #16 | `pg_dump` and restore to set up and test |
| Accounts | One file each, isolated | One database or schema each, to design |
| Cost of moving | None | Rewrite 14 migrations, the `?` placeholders, `PRAGMA`, `lastrowid`, `INSERT OR REPLACE` and the locks; convert and check the data |
| Network access | Same machine only | Any machine |

## When to reconsider

PostgreSQL, if one of these happens and is measured:

1. Two processes or two machines must write the same account.
2. "Database is locked" errors, or a p99 write over 100 ms, during normal use for a week.
3. An office database over 20 GB after retention, or a backup longer than one minute.
4. The cockpit must read from another machine without going through our API.

The thresholds are proposals: they are well above today's load and simple to check.

pgvector, only if the agents need search by meaning over news or dossiers **and** SQLite's full-text search (FTS5) fails a test on about 50 real questions. PostgreSQL alone would not be a reason to add it.

## If we move one day

1. Prepare the schema and import a **copy** of an office database.
2. Compare row counts and the sums of orders, trades and events between the two.
3. Run the storage tests (#16) on both engines.
4. Stop the engine, import the final data and start on PostgreSQL. Keep the SQLite file untouched: going back means starting on that file, and losing what was written after the switch.

Main risk: orders and trades are money. A partial import must stop the switch, never be accepted.

## To run on Luca's machine

The real load is not known from here. On a copy of the office database:

```bash
uv run python scripts/benchmark_storage.py
ls -lh office-copy.db
sqlite3 office-copy.db "SELECT substr(ts, 1, 16) AS minute, COUNT(*) FROM events GROUP BY minute ORDER BY 2 DESC LIMIT 5"
```

The last command gives the five busiest minutes. If the busiest has fewer than about 1,200 events, it is within the "normal day" measured here (20 per second). Also search the engine log for `database is locked`.

To repeat the PostgreSQL side, create an empty database (the script wipes its tables):

```bash
uv run --with "psycopg[binary]" python scripts/benchmark_storage.py --postgres "dbname=bench"
```
