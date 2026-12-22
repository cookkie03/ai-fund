"""Which price bars to ask the vendor for: the first fill, then only the missing part."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

# Days of history per bar size. Intraday sizes are capped by Yahoo, the default vendor (1m: 7 days,
# 5m/15m: 60 days); 1h matches the 90 days kept by retention; two years of daily bars cover a 200-day average.
HISTORY_DAYS: dict[str, int] = {"1m": 6, "5m": 58, "15m": 58, "1h": 90, "1d": 730, "1w": 1825}
BAR_LENGTH: dict[str, timedelta] = {
    "1m": timedelta(minutes=1),
    "5m": timedelta(minutes=5),
    "15m": timedelta(minutes=15),
    "1h": timedelta(hours=1),
}
# The last stored bars are asked again: the newest was still open, the others reveal a vendor restatement.
OVERLAP_BARS = 5
# First bars can start a few days after the window does (weekend, holidays).
FIRST_BAR_TOLERANCE = timedelta(days=7)
# A stored closed bar that moves more than this was restated (stock split): the old history is on another scale.
RESTATEMENT_THRESHOLD = 0.01

_NEW_YORK = ZoneInfo("America/New_York")
_DAILY_CLOSE = time(16, 0)


def parse_ts(raw: str) -> datetime:
    """A stored ISO timestamp as a UTC-aware datetime."""
    value = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def full_start(interval: str, now: datetime) -> datetime:
    """Start of the whole history kept for a bar size."""
    return now - timedelta(days=HISTORY_DAYS.get(interval, 30))


def fetch_start(stored: Sequence[dict[str, Any]], interval: str, now: datetime) -> datetime:
    """Where the next request starts: near the last stored bar, or at the full window.

    ``stored`` are the DB rows in time order. The full window is asked when the
    DB is empty or does not reach far enough back.
    """
    start = full_start(interval, now)
    if not stored or parse_ts(stored[0]["ts"]) > start + FIRST_BAR_TOLERANCE:
        return start
    overlap = stored[-min(OVERLAP_BARS, len(stored))]
    return max(start, parse_ts(overlap["ts"]))


def was_restated(before: Sequence[dict[str, Any]], after: Sequence[dict[str, Any]]) -> bool:
    """True when the vendor changed the close of a bar that was already closed (e.g. after a split)."""
    new_close = {row["ts"]: row["c"] for row in after}
    closed_bars = before[-OVERLAP_BARS:-1]  # the newest stored bar may have been still open
    return any(
        row["c"] and abs(new_close.get(row["ts"], row["c"]) / row["c"] - 1) > RESTATEMENT_THRESHOLD
        for row in closed_bars
    )


def last_daily_close(now: datetime) -> datetime:
    """Most recent weekday 16:00 New York: daily bars fetched before it are incomplete."""
    local = now.astimezone(_NEW_YORK)
    day = local.date()
    if local.time() < _DAILY_CLOSE:
        day -= timedelta(days=1)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return datetime.combine(day, _DAILY_CLOSE, tzinfo=_NEW_YORK)
