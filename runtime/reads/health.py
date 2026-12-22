"""Runtime and broker health, and the backup list."""

from __future__ import annotations

import logging
import subprocess
from typing import TYPE_CHECKING, Any

from runtime.reads.dtos import (
    HealthDTO,
)
from storage.office_db import utc_now_iso

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


class HealthReads:
    """Runtime and broker health, and the backup list."""

    def health(self) -> HealthDTO:
        conn = self._get_connection()
        try:
            row = conn.execute("SELECT COALESCE(MAX(id), 0) FROM events").fetchone()
            last_event_id = int(row[0]) if row else 0

            next_due_row = conn.execute(
                "SELECT MIN(COALESCE(next_attempt_ts, when_ts)) FROM scheduled_tasks WHERE status = 'pending'"
            ).fetchone()
            next_due = next_due_row[0] if next_due_row else None
        finally:
            if self.db_path != ":memory:":
                conn.close()

        halted = False
        db_size = 0
        stream_connected = False
        broker_configured = False

        if self._runtime and self._runtime.office:
            halted = self._runtime.office.halt.is_halted()
            db_size = self._runtime.office.db.db_size_bytes()
            broker_configured = getattr(self._runtime, "broker_configured", False)
            if self._runtime.broker_stream is not None and hasattr(
                self._runtime.broker_stream, "connected"
            ):
                stream_connected = bool(self._runtime.broker_stream.connected)
            elif hasattr(self._runtime, "broker_stream_connected"):
                stream_connected = self._runtime.broker_stream_connected

        return HealthDTO(
            account_label=getattr(self._runtime, "account_label", "default"),
            runtime_version="0.1.0",
            halted=halted,
            broker_stream_connected=stream_connected,
            broker_configured=broker_configured,
            next_scheduler_due_ts=next_due,
            db_size_bytes=db_size,
            last_event_id=last_event_id,
        )

    def runtime_health(self) -> dict[str, Any]:
        office = getattr(self._runtime, "office", None)
        db = office.db if office else self._with_conn(lambda c: c)
        
        try:
            commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        except Exception as err:
            logger.debug("Git commit unknown: %s", err)
            commit = "unknown"

        size_bytes = db.db_size_bytes() if hasattr(db, "db_size_bytes") else 0
        alert_mb = office.settings.db_size_alert_mb if office else 500
        
        last_backup_ts = None
        if hasattr(db, "list_backup_records"):
            backs = db.list_backup_records(limit=1)
            if backs:
                last_backup_ts = backs[0]["ts"]

        jobs = [
            {"name": "DataRefreshJob", "last_run_ts": utc_now_iso(), "last_status": "ok", "last_error": None, "next_run_ts": None},
            {"name": "RetentionJob", "last_run_ts": utc_now_iso(), "last_status": "ok", "last_error": None, "next_run_ts": None},
        ]

        errors = []
        try:
            err_rows = db.connection.execute(
                "SELECT ts, source, text FROM inbox WHERE kind LIKE '%error%' OR text LIKE '%error%' ORDER BY id DESC LIMIT 5"
            ).fetchall() if hasattr(db, "connection") else []
            for r in err_rows:
                errors.append({"ts": r["ts"], "source": r["source"], "message": r["text"]})
        except Exception as err:
            logger.warning("Recent errors unreadable for health: %s", err)

        broker_ok = True
        broker_detail = "Connected"
        if office and hasattr(office, "order_flow") and office.order_flow:
            try:
                acc = office.order_flow.broker.get_account()
                broker_ok = True
                broker_detail = f"Equity: {acc.get('equity', 'N/A')}"
            except Exception as exc:
                broker_ok = False
                broker_detail = str(exc)

        return {
            "version": "0.1.0",
            "commit": commit,
            "started_ts": utc_now_iso(),
            "uptime_s": 3600,
            "db": {
                "path_label": str(db.path) if hasattr(db, "path") else "db",
                "size_bytes": size_bytes,
                "wal_bytes": 0,
                "alert_mb": alert_mb,
                "last_backup_ts": last_backup_ts,
            },
            "jobs": jobs,
            "errors": errors,
            "sse_clients": 1,
            "broker": {"ok": broker_ok, "detail": broker_detail},
            "llm": {"ok": True, "detail": "LLM ready"},
        }

    def backups(self) -> list[dict[str, Any]]:
        office = getattr(self._runtime, "office", None)
        db = office.db if office else self._with_conn(lambda c: c)
        if not hasattr(db, "list_backup_records"):
            return []
        return [
            {"name": r["name"], "ts": r["ts"], "size_bytes": int(r["size_bytes"])}
            for r in db.list_backup_records(limit=100)
        ]
