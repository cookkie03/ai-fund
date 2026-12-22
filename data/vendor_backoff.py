"""Pause of a vendor that answers with a rate limit, remembered in the DB across restarts."""

from __future__ import annotations

import json
import re
import sqlite3
from datetime import UTC, datetime, timedelta
from typing import Any

BACKOFF_START = timedelta(minutes=1)
BACKOFF_MAX = timedelta(hours=1)
_RATE_LIMIT = re.compile(r"\b(429|403)\b|rate.?limit|too many requests", re.IGNORECASE)
_BACKOFF_KEY = "extractor.backoff."


def as_utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def parse_optional_ts(raw: Any) -> datetime | None:
    if not raw:
        return None
    try:
        return as_utc(datetime.fromisoformat(str(raw).replace("Z", "+00:00")))
    except ValueError:
        return None


def is_rate_limited(error: BaseException | str) -> bool:
    return bool(_RATE_LIMIT.search(str(error)))


class VendorBackoff:
    """Per-kind vendor pause after rate limits, persisted in ``system_state``."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn
        try:  # read-only connections (status endpoint) only read it
            self.conn.execute(
                "CREATE TABLE IF NOT EXISTS system_state ("
                "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL)"
            )
        except sqlite3.Error:
            pass

    def _load(self, kind: str) -> dict[str, Any] | None:
        row = self.conn.execute(
            "SELECT value FROM system_state WHERE key = ?", (_BACKOFF_KEY + kind,)
        ).fetchone()
        if not row:
            return None
        try:
            return json.loads(row[0])
        except (TypeError, ValueError):
            return None

    def _save(self, kind: str, value: dict[str, Any] | None, now: datetime) -> None:
        if value is None:
            self.conn.execute("DELETE FROM system_state WHERE key = ?", (_BACKOFF_KEY + kind,))
        else:
            self.conn.execute(
                "INSERT INTO system_state (key, value, updated_ts) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
                (_BACKOFF_KEY + kind, json.dumps(value), as_utc(now).isoformat()),
            )
        self.conn.commit()

    def paused_until(self, kind: str, now: datetime) -> datetime | None:
        state = self._load(kind)
        until = parse_optional_ts(state.get("until")) if state else None
        return until if until and until > as_utc(now) else None

    def last_error(self, kind: str) -> str | None:
        state = self._load(kind)
        return state.get("error") if state else None

    def record_failure(self, kind: str, error: BaseException | str, now: datetime) -> datetime:
        """Pause the vendor: 1 min, doubling up to 1 h while it keeps refusing."""
        state = self._load(kind) or {}
        previous = timedelta(seconds=float(state.get("delay_s") or 0))
        delay = min(BACKOFF_MAX, previous * 2) if previous else BACKOFF_START
        until = as_utc(now) + delay
        self._save(
            kind,
            {"until": until.isoformat(), "delay_s": delay.total_seconds(), "error": str(error)[:300]},
            now,
        )
        return until

    def record_success(self, kind: str, now: datetime) -> None:
        if self._load(kind) is not None:
            self._save(kind, None, now)
