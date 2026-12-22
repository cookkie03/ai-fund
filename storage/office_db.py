"""OfficeDB: the office's SQLite connection, migrations and transactions.

WAL mode, foreign keys, serialized access and re-entrant transactions live
here; the repository methods per aggregate live in ``storage/office/``.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from types import TracebackType
from typing import Any, Self

from storage.migrations import MIGRATIONS
from storage.office.agents import AgentsMixin
from storage.office.bridge import BridgeMixin
from storage.office.cycles import CyclesMixin
from storage.office.logs import LogsMixin
from storage.office.news import NewsMixin
from storage.office.orders import OrdersMixin
from storage.office.reviews import ReviewsMixin
from storage.office.tickers import TickersMixin
from storage.office.versions import VersionsMixin
from storage.timestamps import utc_now_iso

logger = logging.getLogger(__name__)


def parse_state_json(row: Mapping[str, Any] | None) -> Any:
    """Decodes a ``ticker_state`` row's document: ``None`` when absent, ``ValueError`` when malformed."""
    if not row or not row["state_json"]:
        return None
    return json.loads(row["state_json"])


class OfficeDB(
    AgentsMixin,
    CyclesMixin,
    TickersMixin,
    OrdersMixin,
    ReviewsMixin,
    VersionsMixin,
    LogsMixin,
    NewsMixin,
    BridgeMixin,
):
    """Repository gateway for all agent-office persistence."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        if self.path != Path(":memory:"):
            self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._on_commit_callbacks: list[Callable[[], None]] | None = None
        self._tx_depth = 0
        self.event_log: Any = None
        self.on_bridge_relay: Callable[[int], None] | None = None
        # Connection shared across threads (runtime, BridgeRunner, scheduler): every execute
        # goes through the same RLock of transaction(), otherwise `cursor.lastrowid` can
        # report the rowid of a concurrent insert and a writer can end up inside
        # another thread's transaction (#41).
        db_lock = self._lock

        class _SerializedCursor(sqlite3.Cursor):
            """Cursor whose reads also take the connection lock.

            With cycles now running concurrently on the Office worker pool, one thread can
            execute a statement while another fetches from a previous one on the same shared
            connection. Serializing only ``execute`` is not enough: fetches must hold the same
            lock, otherwise reads can observe another statement's state (e.g. a MAX() row
            returning NULL).
            """

            def fetchone(self) -> Any:
                with db_lock:
                    return super().fetchone()

            def fetchmany(self, size: int | None = None) -> Any:
                with db_lock:
                    if size is None:
                        return super().fetchmany()
                    return super().fetchmany(size)

            def fetchall(self) -> Any:
                with db_lock:
                    return super().fetchall()

            def __iter__(self) -> Any:
                while True:
                    with db_lock:
                        row = super().fetchone()
                    if row is None:
                        break
                    yield row

            @property
            def lastrowid(self) -> int | None:
                with db_lock:
                    return super().lastrowid

            @property
            def rowcount(self) -> int:
                with db_lock:
                    return super().rowcount

        class _SerializedConnection(sqlite3.Connection):
            def _serialized_cursor(self) -> _SerializedCursor:
                return self.cursor(factory=_SerializedCursor)

            def execute(self, *args: Any, **kwargs: Any) -> sqlite3.Cursor:
                with db_lock:
                    return self._serialized_cursor().execute(*args, **kwargs)

            def executemany(self, *args: Any, **kwargs: Any) -> sqlite3.Cursor:
                with db_lock:
                    return self._serialized_cursor().executemany(*args, **kwargs)

            def executescript(self, *args: Any, **kwargs: Any) -> sqlite3.Cursor:
                with db_lock:
                    return self._serialized_cursor().executescript(*args, **kwargs)

        self._connection = sqlite3.connect(
            str(self.path),
            isolation_level=None,
            check_same_thread=False,
            factory=_SerializedConnection,
        )
        self._connection.row_factory = sqlite3.Row
        self._connection.execute("PRAGMA journal_mode = WAL")
        self._connection.execute("PRAGMA journal_size_limit = 67108864")
        self._connection.execute("PRAGMA foreign_keys = ON")
        self._init_migrations()
        self._migrate()

    @property
    def connection(self) -> sqlite3.Connection:
        return self._connection

    def _init_migrations(self) -> None:
        self._connection.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_version (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            )
            """
        )

    def _migrate(self) -> None:
        rows = self._connection.execute(
            "SELECT version FROM schema_version ORDER BY version"
        ).fetchall()
        applied = {row["version"] for row in rows}

        for version, name, sql in MIGRATIONS:
            if version not in applied:
                self._connection.execute("BEGIN IMMEDIATE")
                try:
                    for statement in sql.split(";"):
                        stmt = statement.strip()
                        if not stmt:
                            continue
                        try:
                            self._connection.execute(stmt)
                        except sqlite3.OperationalError as oe:
                            msg = str(oe).lower()
                            if "duplicate column name" in msg or "already exists" in msg:
                                pass
                            else:
                                raise
                    self._connection.execute(
                        "INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)",
                        (version, name, utc_now_iso()),
                    )
                    self._connection.commit()
                except Exception:
                    self._connection.rollback()
                    raise

    @property
    def schema_version(self) -> int:
        row = self._connection.execute(
            "SELECT COALESCE(MAX(version), 0) FROM schema_version"
        ).fetchone()
        return int(row[0]) if row else 0

    @contextmanager
    def transaction(self) -> Iterator[Self]:
        with self._lock:
            is_outer = self._tx_depth == 0
            if is_outer:
                self._connection.execute("BEGIN IMMEDIATE")
                self._on_commit_callbacks = []
            self._tx_depth += 1
            try:
                yield self
            except Exception:
                if is_outer:
                    self._on_commit_callbacks = None
                    self._connection.rollback()
                raise
            else:
                if is_outer:
                    self._connection.commit()
                    callbacks = self._on_commit_callbacks or []
                    self._on_commit_callbacks = None
                    for cb in callbacks:
                        try:
                            cb()
                        except Exception:
                            logger.exception("Error executing on_commit callback")
            finally:
                self._tx_depth -= 1

    def add_on_commit(self, callback: Callable[[], None]) -> None:
        """Register a callback to run after the current transaction commits, or run now if autocommit."""
        with self._lock:
            if self._on_commit_callbacks is not None:
                self._on_commit_callbacks.append(callback)
            else:
                callback()

    def close(self) -> None:
        self._connection.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()

    def db_size_bytes(self) -> int:
        if self.path == Path(":memory:"):
            page_count = self._connection.execute("PRAGMA page_count").fetchone()[0]
            page_size = self._connection.execute("PRAGMA page_size").fetchone()[0]
            return int(page_count * page_size)
        try:
            total = self.path.stat().st_size
            wal = self.path.with_name(self.path.name + "-wal")
            if wal.is_file():
                total += wal.stat().st_size
            shm = self.path.with_name(self.path.name + "-shm")
            if shm.is_file():
                total += shm.stat().st_size
            return total
        except OSError:
            return 0

    def check_db_size_alert(self, threshold_mb: int, ts: str | None = None) -> bool:
        """Check if DB size exceeds threshold_mb.

        If so, creates an unread inbox alert if one doesn't already exist (US 102, 117).
        """
        if threshold_mb <= 0:
            return False
        size_bytes = self.db_size_bytes()
        threshold_bytes = threshold_mb * 1024 * 1024
        if size_bytes > threshold_bytes:
            row = self._connection.execute(
                "SELECT id FROM inbox WHERE kind = 'db_size' AND read = 0 LIMIT 1"
            ).fetchone()
            if not row:
                size_mb = size_bytes / (1024 * 1024)
                self.add_inbox(
                    kind="db_size",
                    text=(
                        f"DB size alert: {size_mb:.2f} MB exceeds configured threshold of "
                        f"{threshold_mb} MB"
                    ),
                    ts=ts,
                )
            return True
        return False

    # --- WAL checkpoint ---

    _WAL_CHECKPOINT_MODES = ("PASSIVE", "FULL", "RESTART", "TRUNCATE")

    def checkpoint_wal(self, mode: str = "TRUNCATE") -> dict[str, int]:
        """Run ``PRAGMA wal_checkpoint(<mode>)`` under the DB lock.

        The mode is restricted to PASSIVE/FULL/RESTART/TRUNCATE; anything else
        raises ValueError. Returns a dict with keys ``busy``, ``log_frames`` and
        ``checkpointed_frames`` as reported by SQLite.
        """
        normalized = mode.upper()
        if normalized not in self._WAL_CHECKPOINT_MODES:
            raise ValueError(
                f"Invalid wal_checkpoint mode: {mode!r} (expected one of {self._WAL_CHECKPOINT_MODES})"
            )
        with self._lock:
            row = self._connection.execute(
                f"PRAGMA wal_checkpoint({normalized})"
            ).fetchone()
        return {
            "busy": int(row[0]),
            "log_frames": int(row[1]),
            "checkpointed_frames": int(row[2]),
        }

    # --- Agent registration ---

    # --- Chats & Messages ---

    # --- Scheduled Tasks ---

    # --- Cycles ---

    # --- Ticker State ---

    # --- Watchlist ---

    # --- Blobs ---

    # --- Orders, Events, Trades ---

    # --- Risk limits (versioned) ---

    # --- News and Calendar Queries for Agent Tools ---

    # --- Settings versions ---

    # --- Prompt versions ---

    # --- Backup records ---

    # --- Portfolio Snapshots ---

    # --- Inbox ---

    # --- Registry logging ---

    # --- Bridge & Briefing Persistence ---

