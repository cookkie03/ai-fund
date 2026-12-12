"""Scheduled-task rows: decoding a scheduled_tasks row into a ScheduledTask and recording a task failure."""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from concurrent.futures import Future
from datetime import UTC, datetime
from typing import Any

from scheduling.tasks import (
    ScheduledTask,
    TaskSource,
)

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
