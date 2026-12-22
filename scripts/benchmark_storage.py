"""Measure the office database under our access pattern: one writer, a few short-lived readers.

    uv run python scripts/benchmark_storage.py
    uv run --with "psycopg[binary]" python scripts/benchmark_storage.py --postgres "dbname=bench"

Uses a temporary SQLite database. The PostgreSQL database is wiped: give it an empty one.
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).parents[1]))

SYMBOLS = 50
BARS_PER_SYMBOL = 3_500  # two years of 1h bars
EVENTS = 200_000
READERS = 4
SECONDS = 6.0

TABLES = [
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT NOT NULL)",
    "CREATE TABLE events (id {auto}, ts TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL)",
    "CREATE TABLE bars (symbol TEXT NOT NULL, ts TEXT NOT NULL, c DOUBLE PRECISION, PRIMARY KEY (symbol, ts))",
]
AUTO_ID = {"sqlite": "INTEGER PRIMARY KEY AUTOINCREMENT", "postgres": "BIGSERIAL PRIMARY KEY"}
PAYLOAD = '{"order_id": 1, "status": "submitted", "broker_order_id": "b-1", "event": "accepted"}'


def fill(connection: Any, engine: str, mark: str) -> None:
    """Create the tables with a realistic amount of data."""
    cursor = connection.cursor()
    for table in TABLES:
        cursor.execute(table.format(auto=AUTO_ID[engine]))
    cursor.execute("INSERT INTO orders VALUES (1, 'submitted')")
    bars = [(f"S{s}", f"2026-{b:06d}", 100.0) for s in range(SYMBOLS) for b in range(BARS_PER_SYMBOL)]
    cursor.executemany(f"INSERT INTO bars VALUES ({mark}, {mark}, {mark})", bars)
    events = [("2026-01-01", "order.status_changed", PAYLOAD)] * EVENTS
    cursor.executemany(f"INSERT INTO events (ts, type, payload) VALUES ({mark}, {mark}, {mark})", events)
    connection.commit()


def write_once(connection: Any, mark: str) -> None:
    """One order update with its event, committed to disk, as OrderFlow does."""
    cursor = connection.cursor()
    cursor.execute("UPDATE orders SET status = 'submitted' WHERE id = 1")
    cursor.execute(
        f"INSERT INTO events (ts, type, payload) VALUES ({mark}, {mark}, {mark})",
        ("2026-01-01", "order.status_changed", PAYLOAD),
    )
    connection.commit()


def read_once(connect: Callable[[], Any], mark: str) -> None:
    """One cockpit read: a new connection, 300 bars and the last 50 events, as ReadModel does."""
    connection = connect()
    try:
        cursor = connection.cursor()
        cursor.execute(f"SELECT ts, c FROM bars WHERE symbol = {mark} ORDER BY ts DESC LIMIT 300", ("S7",))
        cursor.fetchall()
        cursor.execute("SELECT id, type, payload FROM events ORDER BY id DESC LIMIT 50")
        cursor.fetchall()
    finally:
        connection.close()


def repeat(action: Callable[[], None], pause: float, stop_at: float, times: list[float], errors: list[str]) -> None:
    """Run `action` until `stop_at`, collecting each duration in milliseconds."""
    while time.perf_counter() < stop_at:
        start = time.perf_counter()
        try:
            action()
            times.append((time.perf_counter() - start) * 1000)
        except Exception as exc:  # counted and printed: an error is a result of the measurement
            errors.append(repr(exc))
        time.sleep(pause)


def report(name: str, times: list[float], errors: list[str]) -> None:
    times.sort()
    p50, p99 = times[len(times) // 2], times[int(len(times) * 0.99)]
    print(f"  {name:<28} {len(times) / SECONDS:8.0f}/s   p50 {p50:6.2f} ms   p99 {p99:6.2f} ms   errors {len(errors)}")


def measure(label: str, connect: Callable[[], Any], connect_reader: Callable[[], Any], mark: str) -> None:
    """Three loads: writer alone, normal day (paced), and everybody at full speed."""
    print(label)
    writer = connect()
    for name, readers, write_pause, read_pause in [
        ("writer alone", 0, 0.0, 0.0),
        ("normal day", READERS, 0.05, 0.1),
        ("full speed", READERS, 0.0, 0.0),
    ]:
        writes: list[float] = []
        reads: list[float] = []
        write_errors: list[str] = []
        read_errors: list[str] = []
        stop_at = time.perf_counter() + SECONDS
        read = lambda: read_once(connect_reader, mark)  # noqa: E731 - same shape as the write below
        threads = [
            threading.Thread(target=repeat, args=(read, read_pause, stop_at, reads, read_errors)) for _ in range(readers)
        ]
        for thread in threads:
            thread.start()
        repeat(lambda: write_once(writer, mark), write_pause, stop_at, writes, write_errors)
        for thread in threads:
            thread.join()
        report(f"{name}: writes", writes, write_errors)
        if reads:
            report(f"{name}: reads", reads, read_errors)
    writer.close()


def measure_sqlite() -> None:
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "office.db"
        connection = sqlite3.connect(path)
        connection.execute("PRAGMA journal_mode = WAL")
        fill(connection, "sqlite", "?")
        connection.close()
        measure(
            f"SQLite {sqlite3.sqlite_version} (WAL), {path.stat().st_size / 1e6:.0f} MB",
            lambda: sqlite3.connect(path),
            lambda: sqlite3.connect(f"file:{path}?mode=ro", uri=True),
            "?",
        )
        start = time.perf_counter()
        source, target = sqlite3.connect(path), sqlite3.connect(Path(folder) / "backup.db")
        source.backup(target)
        source.close()
        target.close()
        print(f"  online backup                {time.perf_counter() - start:8.2f} s")


def measure_postgres(dsn: str) -> None:
    import psycopg

    with psycopg.connect(dsn) as connection:
        connection.execute("DROP TABLE IF EXISTS orders, events, bars")
        fill(connection, "postgres", "%s")
        version = connection.info.server_version // 10_000
    measure(f"PostgreSQL {version} (same machine)", lambda: psycopg.connect(dsn), lambda: psycopg.connect(dsn), "%s")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--postgres", metavar="DSN", help="also measure this empty PostgreSQL database")
    arguments = parser.parse_args()
    print(f"{os.cpu_count()} CPUs, {SYMBOLS * BARS_PER_SYMBOL:,} bars, {EVENTS:,} events, {READERS} readers")
    measure_sqlite()
    if arguments.postgres:
        measure_postgres(arguments.postgres)
