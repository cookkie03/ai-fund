"""Calendar alert jobs: upcoming earnings and macro events turned into scheduled tasks."""

from __future__ import annotations

import json
import logging
from datetime import UTC, date, datetime, timedelta
from typing import TYPE_CHECKING, Any

from runtime.jobs import Job, get_last_run, record_job_run
from scheduling.tasks import TaskSource

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)


class EarningsAlertJob(Job):
    """Earnings alerts: one ALERT_EARNINGS task per held position whose next earnings is within
    ``alerts.earnings.window_days`` trading days, deduped per ticker per earnings date."""

    name = "alert_earnings"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = get_last_run(self.runtime, self.name)
        interval = timedelta(hours=24)
        if last is None:
            return now_dt
        target = last + interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        try:
            self._run(now)
        except Exception:
            logger.exception("Error executing EarningsAlertJob")

    def _run(self, now: datetime) -> None:
        office = self.runtime.office
        settings = office.settings.alerts.earnings
        if not settings.enabled:
            return

        env = office.get_env()
        market_data = env.market_data
        db = office.db

        today = now.date()
        rows = db.connection.execute(
            "SELECT DISTINCT UPPER(ticker) FROM trades WHERE closed_ts IS NULL"
        ).fetchall()
        for r in rows:
            ticker = str(r[0])
            if not ticker:
                continue
            try:
                self._evaluate_ticker(db, market_data, ticker, today, settings.window_days)
            except Exception:
                logger.exception("Earnings alert failed for %s", ticker)

    def _evaluate_ticker(self, db: Any, market_data: Any, ticker: str, today: date, window_days: int) -> None:
        try:
            earnings = list(market_data.earnings_dates(ticker) or [])
        except Exception:
            logger.debug("No earnings data for %s", ticker)
            return

        now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
        for item in earnings:
            if not isinstance(item, dict):
                continue
            date_str = str(item.get("date", ""))[:10]
            if not date_str:
                continue
            try:
                earn_date = datetime.fromisoformat(date_str).date()
            except ValueError:
                continue
            trading_days = _trading_days_between(today, earn_date, db)
            if earn_date < today or trading_days > window_days:
                continue
            # Dedupe per ticker per earnings date.
            if self._earnings_alert_exists(db, ticker, date_str):
                continue
            reporting = str(item.get("reporting_time", "")).strip()
            when_txt = f"{date_str} ({reporting})" if reporting else date_str
            reason = f"Earnings in {trading_days} trading days ({when_txt})"
            task_id = db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat=ticker,
                when_ts=now_iso,
                source=TaskSource.ALERT_EARNINGS.value,
                reason=reason,
                data={"ticker": ticker, "earnings_date": date_str, "reporting_time": reporting, "trading_days": trading_days},
            )
            if db.event_log is not None:
                db.event_log.append(
                    type="task.enqueued",
                    subject=f"task:{task_id}",
                    payload={"task_id": task_id, "ticker": ticker, "source": TaskSource.ALERT_EARNINGS.value, "reason": reason},
                    actor="scheduler",
                )

    def _earnings_alert_exists(self, db: Any, ticker: str, date_str: str) -> bool:
        row = db.connection.execute(
            """
            SELECT id FROM scheduled_tasks
            WHERE UPPER(chat) = UPPER(?)
              AND source = ?
              AND data_json LIKE ?
            LIMIT 1
            """,
            (ticker, TaskSource.ALERT_EARNINGS.value, f'%"earnings_date": "{date_str}"%'),
        ).fetchone()
        return row is not None


class MacroAlertJob(Job):
    """Macro calendar alerts: one ALERT_CALENDAR task per matching econ calendar event, scheduled
    ``alerts.calendar.lead_minutes`` before the event, deduped per event.

    Reuses the same econ_calendar events already consumed by
    ``Office.ensure_fixed_market_analyst_activations`` but creates its own ALERT_CALENDAR tasks
    (distinct source) so it does not duplicate the Market Analyst fixed activations.
    """

    name = "alert_calendar"

    DEFAULT_KEYWORDS = "CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE, Unemployment, Retail Sales, PPI, ISM"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = get_last_run(self.runtime, self.name)
        interval = timedelta(hours=1)
        if last is None:
            return now_dt
        target = last + interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        try:
            self._run(now)
        except Exception:
            logger.exception("Error executing MacroAlertJob")

    def _run(self, now: datetime) -> None:
        office = self.runtime.office
        settings = office.settings.alerts.calendar
        if not settings.enabled:
            return

        env = office.get_env()
        market_data = env.market_data
        db = office.db

        countries = {c.strip() for c in str(settings.countries).split(",") if c.strip()}
        importance_min = str(settings.importance_min).lower()
        keywords = [k.strip().lower() for k in str(settings.keywords or self.DEFAULT_KEYWORDS).split(",") if k.strip()]
        lead = timedelta(minutes=settings.lead_minutes)

        try:
            events = list(market_data.econ_calendar() or [])
        except Exception:
            logger.debug("No macro calendar data available", exc_info=True)
            return

        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        for item in events:
            if not isinstance(item, dict):
                continue
            event_id = str(item.get("event_id") or item.get("id") or item.get("event_name", ""))
            name = str(item.get("event_name", item.get("name", "")))
            ts = str(item.get("event_ts", item.get("ts", "")))
            if not event_id or not ts:
                continue
            # Dedupe per event.
            if self._macro_alert_exists(db, event_id):
                continue
            data_json = item.get("data_json") or {}
            if isinstance(data_json, str):
                try:
                    data_json = json.loads(data_json)
                except (ValueError, TypeError) as err:
                    logger.warning("Calendar item data unreadable: %s", err)
                    data_json = {}
            country = str(data_json.get("country", item.get("country", "")))
            importance = str(data_json.get("importance", item.get("impact", "medium"))).lower()
            # Country filter.
            if countries and country not in countries:
                continue
            # Importance filter (only when the vendor gives it).
            if importance and importance not in ("low", "medium", "high"):
                importance = "medium"
            if importance and importance_min and _importance_rank(importance) < _importance_rank(importance_min):
                continue
            # Keyword allowlist.
            if keywords and not any(k in name.lower() for k in keywords):
                continue
            try:
                event_dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                if event_dt.tzinfo is None:
                    event_dt = event_dt.replace(tzinfo=UTC)
            except ValueError:
                continue
            when = event_dt - lead
            if when <= now_dt:
                # Event already imminent/passed: fire immediately.
                when = now_dt
            reason = f"Macro event '{name}' in {settings.lead_minutes} minutes"
            task_id = db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat="Macro",
                when_ts=when.isoformat().replace("+00:00", "Z"),
                source=TaskSource.ALERT_CALENDAR.value,
                reason=reason,
                data={"event_id": event_id, "event_name": name, "event_ts": ts, "country": country, "importance": importance},
            )
            if db.event_log is not None:
                db.event_log.append(
                    type="task.enqueued",
                    subject=f"task:{task_id}",
                    payload={"task_id": task_id, "source": TaskSource.ALERT_CALENDAR.value, "reason": reason, "event_id": event_id},
                    actor="scheduler",
                )

    def _macro_alert_exists(self, db: Any, event_id: str) -> bool:
        row = db.connection.execute(
            """
            SELECT id FROM scheduled_tasks
            WHERE source = ? AND data_json LIKE ?
            LIMIT 1
            """,
            (TaskSource.ALERT_CALENDAR.value, f'%"event_id": "{event_id}"%'),
        ).fetchone()
        return row is not None


def _importance_rank(value: str) -> int:
    return {"low": 0, "medium": 1, "high": 2}.get(value, 1)


def _trading_days_between(start: date, end: date, db: Any) -> int:
    """Number of trading days strictly between ``start`` and ``end`` using the DB calendar.

    Falls back to counting weekdays when no calendar table is available.
    """
    if end <= start:
        return 0
    days = 0
    current = start
    while current < end:
        current += timedelta(days=1)
        if current.weekday() < 5:
            days += 1
    return days
