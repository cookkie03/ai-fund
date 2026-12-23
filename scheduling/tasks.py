"""Pure logic for Scheduled tasks and Trigger engine routing/dispatching.

Requirements:
- Pure functions, no I/O, no DB, no LLM, no network.
- Frozen dataclasses.
- Decimal for money/prices.
- Type hints and ruff line length <= 100.
"""

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from enum import StrEnum
from typing import Any
from zoneinfo import ZoneInfo

logger = logging.getLogger(__name__)

_NEW_YORK = ZoneInfo("America/New_York")
_SESSION_CLOSE = time(16, 0)

# With record_task_failure's delays (1, 2, 4... minutes, at most 1 hour) this is about 2 hours of retries.
MAX_DELIVERY_ATTEMPTS = 8


class TaskSource(StrEnum):
    """Source of a scheduled task."""

    ALERT_PRICE = "alert_price"
    ALERT_CALENDAR = "alert_calendar"
    ALERT_EARNINGS = "alert_earnings"
    ALERT_MARKET = "alert_market"
    AGENT = "agent"
    MARKET_MESSAGE = "market_message"
    MANUAL = "manual"
    FIXED_BASE = "fixed_base"
    RECOVERY = "recovery"
    TRADE_REVIEW = "trade_review"


@dataclass(frozen=True)
class ScheduledTask:
    """Frozen dataclass representing an invocation scheduled for an agent."""

    agent: str
    chat: str
    when: datetime
    source: TaskSource
    reason: str
    data: dict[str, Any] = field(default_factory=dict)
    merged_from: tuple[str, ...] = field(default_factory=tuple)
    task_id: str = ""
    attempts: int = 0
    next_attempt_not_before: datetime | None = None

    def __post_init__(self) -> None:
        if self.when.utcoffset() is None or self.when.tzinfo != UTC:
            raise ValueError(f"Task 'when' must be a UTC datetime, got {self.when}")
        if self.next_attempt_not_before is not None:
            if (
                self.next_attempt_not_before.utcoffset() is None
                or self.next_attempt_not_before.tzinfo != UTC
            ):
                raise ValueError("Task 'next_attempt_not_before' must be a UTC datetime")


TradingCalendar = Any | Callable[[date], bool]


def _is_trading_day(cal: TradingCalendar, day: date) -> bool:
    if hasattr(cal, "is_trading_day"):
        return bool(cal.is_trading_day(day))
    if callable(cal):
        return bool(cal(day))
    return day.weekday() < 5


def add_trading_days(start_date: date, count: int, calendar: TradingCalendar) -> date:
    """Advance `count` trading days forward from `start_date`."""
    current = start_date
    added = 0
    while added < count:
        current += timedelta(days=1)
        if _is_trading_day(calendar, current):
            added += 1
    return current


def market_day(now: datetime) -> date:
    """Today in New York: at 21:00 there the UTC date is already tomorrow."""
    return now.astimezone(_NEW_YORK).date()


def next_session_day(now: datetime, calendar: TradingCalendar) -> date:
    """Day of the session open now, or of the next one: Thursday at 17:00 in New York gives Friday.

    The checks of a ticker count from here. They fall at 00:00 UTC, the evening before in New York, and a
    check ends the buys not filled: counted from today, a buy of the evening would never see the market open.
    """
    local = now.astimezone(_NEW_YORK)
    if _is_trading_day(calendar, local.date()) and local.time() < _SESSION_CLOSE:
        return local.date()
    return add_trading_days(local.date(), 1, calendar)


def clamp_schedule_date(
    requested: datetime,
    now: datetime,
    min_trading_days: int,
    max_trading_days: int,
    calendar: TradingCalendar,
    first_day: date | None = None,
) -> datetime:
    """Limits an agent-chosen date between min and max trading days from ``first_day`` (default: today)."""
    if requested.utcoffset() is None or now.utcoffset() is None:
        raise ValueError("Dates must be timezone-aware (UTC)")

    first_day = first_day or now.date()
    min_date = add_trading_days(first_day, min_trading_days, calendar)
    max_date = add_trading_days(first_day, max_trading_days, calendar)

    req_date = requested.date()

    if req_date < min_date:
        return datetime.combine(min_date, requested.time(), tzinfo=requested.tzinfo)
    if req_date > max_date:
        return datetime.combine(max_date, requested.time(), tzinfo=requested.tzinfo)
    return requested


def make_external_alert_task(
    alert_type: str | TaskSource,
    ticker: str,
    reason: str,
    now: datetime,
    data: dict[str, Any] | None = None,
) -> ScheduledTask:
    """Transform an external alert (price, calendar, earnings) into an immediate task (US 12)."""
    if isinstance(alert_type, str):
        norm = alert_type.lower().strip()
        if "price" in norm:
            source = TaskSource.ALERT_PRICE
        elif "calendar" in norm:
            source = TaskSource.ALERT_CALENDAR
        elif "earning" in norm:
            source = TaskSource.ALERT_EARNINGS
        else:
            try:
                source = TaskSource(norm)
            except ValueError:
                source = TaskSource.ALERT_PRICE
    else:
        source = alert_type

    utc_now = now if now.tzinfo is not None else now.replace(tzinfo=UTC)

    return ScheduledTask(
        agent="portfolio_manager",
        chat=ticker.upper().strip(),
        when=utc_now,
        source=source,
        reason=reason.strip(),
        data=data or {},
    )


def merge_tasks(tasks: Sequence[ScheduledTask]) -> tuple[ScheduledTask, ...]:
    """Fuse queued tasks for the same agent+chat into one composite task.

    Earliest 'when', reasons concatenated, data merged under a list, merged_from set.
    Tasks for different chats or agents are untouched. Deterministic ordering.
    """
    if not tasks:
        return ()

    # Group preserving deterministic order of appearance
    groups: dict[tuple[str, str], list[ScheduledTask]] = {}
    for task in tasks:
        key = (task.agent, task.chat)
        if key not in groups:
            groups[key] = []
        groups[key].append(task)

    merged: list[ScheduledTask] = []
    # Deterministic sort of groups by key (agent, chat)
    for (agent, chat), group in sorted(groups.items(), key=lambda item: item[0]):
        if len(group) == 1:
            merged.append(group[0])
            continue

        # Earliest when
        earliest_task = min(group, key=lambda t: t.when)
        earliest_when = earliest_task.when

        # Concatenate reasons in order of when, then task_id
        ordered_group = sorted(group, key=lambda t: (t.when, t.task_id))
        reasons = [t.reason for t in ordered_group if t.reason]
        combined_reason = " | ".join(reasons)

        # Collect merged_from task ids
        merged_ids: list[str] = []
        for t in ordered_group:
            if t.merged_from:
                merged_ids.extend(t.merged_from)
            elif t.task_id:
                merged_ids.append(t.task_id)

        # Data merged under a list
        combined_data: dict[str, Any] = {
            "items": [t.data for t in ordered_group if t.data],
        }

        composite = ScheduledTask(
            task_id=earliest_task.task_id or (merged_ids[0] if merged_ids else ""),
            agent=agent,
            chat=chat,
            when=earliest_when,
            source=earliest_task.source,
            reason=combined_reason,
            data=combined_data,
            merged_from=tuple(merged_ids),
            attempts=max(t.attempts for t in group),  # a failing group keeps slowing down
        )
        merged.append(composite)

    return tuple(merged)


_SOURCE_LABELS: dict[TaskSource, str] = {
    TaskSource.ALERT_PRICE: "Price Alert",
    TaskSource.ALERT_CALENDAR: "Calendar Alert",
    TaskSource.ALERT_EARNINGS: "Earnings Alert",
    TaskSource.ALERT_MARKET: "Market Shock Alert",
    TaskSource.AGENT: "Agent Scheduled Check",
    TaskSource.MARKET_MESSAGE: "Market Analyst Message",
    TaskSource.MANUAL: "Manual Request",
    TaskSource.FIXED_BASE: "Fixed Base Activation",
    TaskSource.RECOVERY: "Recovery after interruption",
    TaskSource.TRADE_REVIEW: "Trade Review",
}


def _format_data(data: dict[str, Any]) -> str:
    if not data:
        return "No additional data"
    lines = []
    for k, v in sorted(data.items(), key=lambda x: str(x[0])):
        if isinstance(v, Decimal):
            lines.append(f"- {k}: {v}")
        elif isinstance(v, list):
            lines.append(f"- {k}: {len(v)} items")
        else:
            lines.append(f"- {k}: {v}")
    return "\n".join(lines)


def translate_task(task: ScheduledTask) -> str:
    """Deterministic English prompt builder producing the PM opening prompt text."""
    source_label = _SOURCE_LABELS.get(task.source, task.source.value)
    data_formatted = _format_data(task.data)
    return (
        f"Source: {source_label}\n"
        f"Ticker: {task.chat}\n"
        f"Reason: {task.reason}\n"
        f"Data:\n{data_formatted}"
    )


def record_task_failure(task: ScheduledTask, now: datetime) -> ScheduledTask:
    """Calculates backoff for a failed task delivery and increments attempts.

    Backoff formula: at least 60s * 2**attempts capped at 1h (3600s).
    """
    new_attempts = task.attempts + 1
    delay_seconds = min(60 * (2**task.attempts), 3600)
    next_attempt = now + timedelta(seconds=delay_seconds)
    return replace(task, attempts=new_attempts, next_attempt_not_before=next_attempt)


def ensure_next_check_task(
    db: Any,
    event_log: Any,
    ticker: str,
    next_check_date: str | date | datetime | None,
    note: str | None = None,
) -> int | None:
    """Ensure a Scheduled task (source AGENT) exists for a ticker's next check date.

    Dedupe: if a pending task already exists for this ticker on the same date, returns its id
    without creating a duplicate. The task is scheduled for the start of the given date.
    """
    if next_check_date is None:
        return None
    if isinstance(next_check_date, datetime):
        when_dt = next_check_date
        if when_dt.tzinfo is None:
            when_dt = when_dt.replace(tzinfo=UTC)
    elif isinstance(next_check_date, date):
        when_dt = datetime.combine(next_check_date, datetime.min.time(), tzinfo=UTC)
    else:
        try:
            when_dt = datetime.fromisoformat(str(next_check_date).replace("Z", "+00:00"))
            if when_dt.tzinfo is None:
                when_dt = when_dt.replace(tzinfo=UTC)
        except (ValueError, TypeError) as err:
            logger.warning("Next check date unparseable: %s", err)
            return None
    sym = ticker.upper().strip()
    when_iso = when_dt.isoformat().replace("+00:00", "Z")
    date_prefix = when_iso[:10]
    # Dedupe: a pending task for this ticker on the same date already scheduled.
    existing = db.connection.execute(
        """
        SELECT id FROM scheduled_tasks
        WHERE UPPER(chat) = UPPER(?)
          AND source = ?
          AND SUBSTR(when_ts, 1, 10) = ?
          AND status = 'pending'
        LIMIT 1
        """,
        (sym, TaskSource.AGENT.value, date_prefix),
    ).fetchone()
    if existing:
        return int(existing["id"])
    task_id = db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat=sym,
        when_ts=when_iso,
        source=TaskSource.AGENT.value,
        reason=(note or "").strip() or f"Next check on {sym}",
        data={"ticker": sym, "next_check_date": date_prefix},
    )
    if event_log is not None:
        event_log.append(
            type="task.enqueued",
            subject=f"task:{task_id}",
            payload={"task_id": task_id, "ticker": sym, "source": TaskSource.AGENT.value, "reason": f"Next check on {sym}"},
            actor="office",
        )
    return task_id


def premarket_at(day: date, premarket_open: str) -> datetime:
    """The pre-market activation instant (UTC) on ``day``; a malformed ``HH:MM`` falls back to 09:00."""
    try:
        hour_str, min_str = premarket_open.split(":")
        hour, minute = int(hour_str), int(min_str)
    except (ValueError, TypeError, AttributeError) as err:
        logger.warning("Premarket open time unparseable, using 09:00: %s", err)
        hour, minute = 9, 0
    return datetime.combine(day, datetime.min.time(), tzinfo=UTC).replace(hour=hour, minute=minute)
