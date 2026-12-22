"""SystemHalt: the persisted trading halt flag that blocks new orders."""

from __future__ import annotations

import logging
from typing import Any

from execution.order_types import BracketBroker
from storage.office_db import OfficeDB, utc_now_iso

logger = logging.getLogger(__name__)


class SystemHalt:
    """Manages system halt state stored durably in OfficeDB."""

    def __init__(
        self,
        db: OfficeDB,
        broker: BracketBroker | None = None,
        event_log: Any = None,
    ) -> None:
        self._db = db
        self._broker = broker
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
        row = self._db.connection.execute(
            "SELECT value FROM system_state WHERE key = 'halted'"
        ).fetchone()
        if not row:
            return False
        return row["value"] == "1"

    def __call__(self, cancel_open: bool = True) -> None:
        """Allow halt(cancel_open=True) directly on the Halt instance."""
        self.halt(cancel_open=cancel_open)

    def halt(self, cancel_open: bool = True) -> None:
        ts = utc_now_iso()
        with self._db.transaction():
            self._db.connection.execute(
                """
                INSERT INTO system_state (key, value, updated_ts)
                VALUES ('halted', '1', ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_ts = excluded.updated_ts
                """,
                (ts,),
            )
            self._db.add_inbox("halt", "System halted: trading stopped", ts=ts)
            if self._event_log is not None:
                self._event_log.append(
                    type="halt.changed",
                    subject="halt",
                    payload={"halted": True, "cancel_open": cancel_open},
                    actor="system",
                )

        if cancel_open and self._broker is not None:
            # Cancel open orders, except a PM sell: it is the bracket's take profit, and
            # cancelling it would cancel the stop too and leave the position unprotected.
            rows = self._db.connection.execute(
                """
                SELECT id, broker_order_id, client_order_id, status
                FROM orders
                WHERE status IN ('submitted', 'open', 'queued')
                  AND id NOT IN (SELECT order_id FROM order_events WHERE event = 'tp_modified_for_sell')
                """
            ).fetchall()
            for row in rows:
                order_id = row["id"]
                b_id = row["broker_order_id"]
                if b_id:
                    try:
                        self._broker.cancel(b_id)
                    except Exception as exc:
                        # The order may still be live at the broker: keep its status so the broker
                        # sync reconciles it, and tell the operator.
                        logger.warning("Halt could not cancel order %s at the broker: %s", b_id, exc)
                        self._db.insert_order_event(
                            order_id, "cancel_failed", {"reason": "System halt", "error": str(exc)}, ts=ts
                        )
                        self._db.add_inbox(
                            "cancel_failed",
                            f"Halt could not cancel order {row['client_order_id']} at the broker: {exc}",
                            ts=ts,
                        )
                        continue
                self._db.update_order_status(order_id, status="cancelled")
                self._db.insert_order_event(
                    order_id,
                    "cancelled",
                    {"reason": "System halt"},
                    ts=ts,
                )

    def resume(self) -> None:
        ts = utc_now_iso()
        with self._db.transaction():
            self._db.connection.execute(
                """
                INSERT INTO system_state (key, value, updated_ts)
                VALUES ('halted', '0', ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_ts = excluded.updated_ts
                """,
                (ts,),
            )
            self._db.add_inbox("resume", "System resumed: trading allowed", ts=ts)
            if self._event_log is not None:
                self._event_log.append(
                    type="halt.changed",
                    subject="halt",
                    payload={"halted": False},
                    actor="system",
                )
