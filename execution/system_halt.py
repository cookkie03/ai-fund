"""SystemHalt: the persisted trading halt flag that blocks new orders."""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any

from storage.office_db import OfficeDB, utc_now_iso

logger = logging.getLogger(__name__)


class SystemHalt:
    """Manages system halt state stored durably in OfficeDB."""

    def __init__(
        self,
        db: OfficeDB,
        event_log: Any = None,
    ) -> None:
        self._db = db
        # Set by OrderFlow: cancels the working orders at the broker and records the outcome.
        self.cancel_orders: Callable[[], Any] | None = None
        self._event_log = event_log
        self._init_db()

    def _init_db(self) -> None:
        with self._db.transaction():
            self._db.connection.execute(
                """
                CREATE TABLE IF NOT EXISTS system_state (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_ts TEXT NOT NULL
                )
                """
            )

    def is_halted(self) -> bool:
        return self._read("halted") == "1"

    def cancels_orders(self) -> bool:
        """Whether the system is halted and the halt asked to cancel the open orders."""
        return self.is_halted() and self._read("halt_cancel_open") == "1"

    def halted_since(self) -> str:
        """When the current halt started."""
        return self._read("halted", column="updated_ts") or ""

    def _read(self, key: str, column: str = "value") -> str | None:
        row = self._db.connection.execute("SELECT * FROM system_state WHERE key = ?", (key,)).fetchone()
        return row[column] if row else None

    def _write(self, key: str, value: str, ts: str) -> None:
        self._db.connection.execute(
            """
            INSERT INTO system_state (key, value, updated_ts)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_ts = excluded.updated_ts
            """,
            (key, value, ts),
        )

    def __call__(self, cancel_open: bool = True) -> None:
        """Allow halt(cancel_open=True) directly on the Halt instance."""
        self.halt(cancel_open=cancel_open)

    def halt(self, cancel_open: bool = True) -> None:
        ts = utc_now_iso()
        with self._db.transaction():
            self._write("halted", "1", ts)
            self._write("halt_cancel_open", "1" if cancel_open else "0", ts)
            self._db.add_inbox("halt", "System halted: trading stopped", ts=ts)
            if self._event_log is not None:
                self._event_log.append(
                    type="halt.changed",
                    subject="halt",
                    payload={"halted": True, "cancel_open": cancel_open},
                    actor="system",
                )

        if cancel_open and self.cancel_orders is not None:
            try:
                self.cancel_orders()
            except Exception as exc:
                # The halt itself must hold whatever happens to the orders.
                logger.exception("Cancelling the orders at the halt failed")
                self._db.add_inbox("cancel_failed", f"The halt is on, but cancelling the open orders failed: {exc}.")

    def resume(self) -> None:
        ts = utc_now_iso()
        with self._db.transaction():
            self._write("halted", "0", ts)
            self._db.add_inbox("resume", "System resumed: trading allowed", ts=ts)
            if self._event_log is not None:
                self._event_log.append(
                    type="halt.changed",
                    subject="halt",
                    payload={"halted": False},
                    actor="system",
                )
