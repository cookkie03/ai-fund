"""Runtime and broker health, and the backup list."""

from __future__ import annotations

import logging
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any

from runtime.reads.dtos import (
    HealthDTO,
)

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
        """What the Health page shows. A value nobody has stored or checked is None, never a guess."""
        office = self._runtime.office
        db = office.db
        backups = db.list_backup_records(limit=1)
        started_ts, job_runs, job_ends, errors, last_run = self._with_conn(_health_rows)
        uptime_s = None
        if started_ts:
            started = datetime.fromisoformat(started_ts.replace("Z", "+00:00"))
            uptime_s = max(0, int((self._now() - started).total_seconds()))
        wal = Path(f"{db.path}-wal")
        return {
            "version": "0.1.0",
            "commit": _git_commit(),
            "started_ts": started_ts,
            "uptime_s": uptime_s,
            "db": {
                "path_label": str(db.path),
                "size_bytes": db.db_size_bytes(),
                "wal_bytes": wal.stat().st_size if wal.exists() else 0,
                "alert_mb": office.settings.db_size_alert_mb,
                "last_backup_ts": backups[0]["ts"] if backups else None,
            },
            "jobs": [
                _job_state(job, job_runs.get(f"job:{job.name}"), job_ends.get(f"job:{job.name}"), office.halt.is_halted())
                for job in self._runtime.scheduler.jobs
            ],
            "errors": errors,
            "sse_clients": self._runtime.sse_clients,
            "broker": _check_broker(office),
            "llm": _model_state(last_run),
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


def _git_commit() -> str | None:
    """The commit this code runs from, None outside a git checkout (the Docker image)."""
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError) as err:
        logger.debug("Git commit unknown: %s", err)
        return None


def _job_state(job: Any, stored_run: str | None, stored_end: dict[str, Any] | None, halted: bool) -> dict[str, Any]:
    """Last run, outcome and next run of a job: from memory, or from the events after a restart."""
    if job.last_run is not None:
        last_run, status, error = job.last_run.isoformat(), "error" if job.last_error else "ok", job.last_error
    else:
        last_run = stored_run if job.stores_runs else None
        error = stored_end["error"] if stored_end else None
        status = None if stored_end is None else "error" if error else "ok"
    # During a halt no job runs, so the time computed before it is not true any more.
    next_run = None if halted or job.next_due is None else job.next_due.isoformat()
    return {"name": job.name, "last_run_ts": last_run, "last_status": status, "last_error": error, "next_run_ts": next_run}


def _health_rows(
    conn: Any,
) -> tuple[str | None, dict[str, str], dict[str, dict[str, Any]], list[dict[str, Any]], dict[str, Any] | None]:
    """Last start, last run and last outcome of each job, recent errors and the last agent run."""
    started = conn.execute("SELECT ts FROM events WHERE type = 'runtime.started' ORDER BY id DESC LIMIT 1").fetchone()
    jobs = conn.execute(
        "SELECT subject, COALESCE(json_extract(payload, '$.ts'), ts) AS ran FROM events "
        "WHERE id IN (SELECT MAX(id) FROM events WHERE type = 'job.ran' GROUP BY subject)"
    )
    job_runs = {row["subject"]: row["ran"] for row in jobs}
    ends = conn.execute(
        "SELECT subject, json_extract(payload, '$.error') AS error FROM events "
        "WHERE id IN (SELECT MAX(id) FROM events WHERE type = 'job.finished' GROUP BY subject)"
    )
    job_ends = {row["subject"]: dict(row) for row in ends}
    errors = conn.execute(
        "SELECT ts, kind, text FROM inbox WHERE kind LIKE '%error%' OR text LIKE '%error%' ORDER BY id DESC LIMIT 5"
    )
    recent = [{"ts": row["ts"], "source": row["kind"], "message": row["text"]} for row in errors]
    # A cancelled run says nothing about the model.
    run = conn.execute(
        "SELECT ts, json_extract(payload, '$.status') AS status, json_extract(payload, '$.error') AS error "
        "FROM events WHERE type = 'agent.run_finished' AND json_extract(payload, '$.status') != 'RunCancelled' "
        "ORDER BY id DESC LIMIT 1"
    ).fetchone()
    return started["ts"] if started else None, job_runs, job_ends, recent, dict(run) if run else None


def _check_broker(office: Any) -> dict[str, Any]:
    """Ask the broker for the account now."""
    try:
        account = office.broker_reader.get_account()  # the order adapter cannot read the account
    except Exception as exc:  # noqa: BLE001 - any failure is the answer the page shows
        logger.warning("Broker check failed: %s", exc)
        return {"ok": False, "detail": str(exc)}
    return {"ok": True, "detail": f"Equity: {account.get('equity', 'not available')}"}


def _model_state(last_run: dict[str, Any] | None) -> dict[str, Any]:
    """Outcome of the last agent run: the model is not called just to fill this page."""
    if last_run is None:
        return {"ok": None, "detail": "No agent has run yet"}
    if last_run["status"] == "ok":
        return {"ok": True, "detail": f"Last agent run succeeded, {last_run['ts']}"}
    return {"ok": False, "detail": f"Last agent run failed: {last_run['error'] or last_run['status']}"}
