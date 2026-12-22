"""Scheduled-task rows: decoding a scheduled_tasks row into a ScheduledTask and recording a task failure."""

from __future__ import annotations

import json
import logging
import sys
from collections.abc import Callable
from concurrent.futures import Future
from datetime import UTC, datetime
from typing import Any

from scheduling.tasks import (
    MAX_DELIVERY_ATTEMPTS,
    ScheduledTask,
    TaskSource,
    record_task_failure,
)
from storage.office_db import OfficeDB

logger = logging.getLogger(__name__)


def row_to_scheduled_task(raw: Any) -> ScheduledTask:
    if isinstance(raw, ScheduledTask):
        return raw
    if isinstance(raw, dict):
        src_val = raw.get("source", "agent")
        try:
            source = TaskSource(src_val)
        except ValueError:
            source = TaskSource.AGENT

        when_raw = raw.get("when") or raw.get("when_ts")
        if isinstance(when_raw, str):
            when_dt = datetime.fromisoformat(when_raw.replace("Z", "+00:00"))
        elif isinstance(when_raw, datetime):
            when_dt = when_raw
        else:
            when_dt = datetime.now(UTC)
        if when_dt.tzinfo is None:
            when_dt = when_dt.replace(tzinfo=UTC)

        next_raw = raw.get("next_attempt_ts") or raw.get("next_attempt_not_before")
        next_dt = None
        if isinstance(next_raw, str):
            next_dt = datetime.fromisoformat(next_raw.replace("Z", "+00:00"))
            if next_dt.tzinfo is None:
                next_dt = next_dt.replace(tzinfo=UTC)
        elif isinstance(next_raw, datetime):
            next_dt = next_raw if next_raw.tzinfo else next_raw.replace(tzinfo=UTC)

        data = raw.get("data")
        if data is None and raw.get("data_json"):
            try:
                data = json.loads(raw["data_json"])
            except (ValueError, TypeError) as err:
                logger.warning("Scheduled task data unreadable: %s", err)
                data = {}

        return ScheduledTask(
            agent=raw.get("agent", "portfolio_manager"),
            chat=raw.get("chat", ""),
            when=when_dt,
            source=source,
            reason=raw.get("reason", ""),
            data=data or {},
            task_id=str(raw.get("id") or raw.get("task_id", "")),
            attempts=int(raw.get("attempts", 0)),
            next_attempt_not_before=next_dt,
        )
    raise TypeError(f"Cannot convert {type(raw)} to ScheduledTask")


def log_task_failure(label: str) -> Callable[[Future], None]:
    """Done-callback that logs a background job's exception instead of losing it."""

    def _callback(future: Future) -> None:
        if not future.cancelled() and future.exception() is not None:
            logger.error("%s failed", label, exc_info=future.exception())

    return _callback


def record_delivery_failure(db: OfficeDB, task: ScheduledTask, error: Exception, now: datetime) -> None:
    """Try the task again later; after the last attempt stop and tell Luca in the inbox."""
    retry_at = record_task_failure(task, now).next_attempt_not_before
    retry_iso = retry_at.isoformat().replace("+00:00", "Z")
    # A trade review never gives up: its attempts also count the reviews that failed (workflows/trade_review.py).
    limit = sys.maxsize if task.source == TaskSource.TRADE_REVIEW else MAX_DELIVERY_ATTEMPTS
    # A merged delivery failed as a whole: every task in it counts the attempt and waits.
    with db.transaction():
        gave_up = [
            f"#{task_id}"
            for task_id in task.merged_from or (task.task_id,)
            if db.record_failed_delivery(int(task_id), retry_iso, limit)
        ]
        if gave_up:
            db.add_inbox(
                "error",
                f"Task {', '.join(gave_up)} on {task.chat} was not delivered after {MAX_DELIVERY_ATTEMPTS} "
                f"attempts and will not be tried again: {task.reason} ({error})",
                ts=now.isoformat().replace("+00:00", "Z"),
            )
