"""Periodic and scheduled jobs for the event-driven runtime scheduler."""

from __future__ import annotations

import json
import logging
from abc import ABC, abstractmethod
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from config.defaults import BAR_TIMEFRAMES
from execution.order_draft import parse_draft_json
from scheduling.tasks import add_trading_days, premarket_at

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)


def get_last_run(runtime: Runtime, job_name: str) -> datetime | None:
    try:
        row = runtime.office.db.connection.execute(
            """
            SELECT payload, ts FROM events
            WHERE type = 'job.ran' AND subject = ?
            ORDER BY id DESC LIMIT 1
            """,
            (f"job:{job_name}",),
        ).fetchone()
        if not row:
            return None
        payload = json.loads(row["payload"]) if row["payload"] else {}
        ts_str = payload.get("ts") or row["ts"]
        ts_str = str(ts_str).replace("Z", "+00:00")
        dt = datetime.fromisoformat(ts_str)
        return dt if dt.tzinfo else dt.replace(tzinfo=UTC)
    except Exception:
        logger.exception("Error reading last run for %s", job_name)
        return None


def record_job_run(runtime: Runtime, job_name: str, now: datetime) -> None:
    try:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        with runtime.office.db.transaction():
            runtime.event_log.append(
                type="job.ran",
                subject=f"job:{job_name}",
                payload={"job": job_name, "ts": now_dt.isoformat()},
                actor="scheduler",
            )
    except Exception:
        logger.exception("Failed to record job.ran event for %s", job_name)


class Job(ABC):
    """Abstract base class for scheduled recurring jobs."""

    name: str

    @abstractmethod
    def next_run(self, now: datetime) -> datetime | None:
        """Return the next datetime when this job should run, or None if not scheduled."""
        ...

    @abstractmethod
    def run(self, now: datetime) -> None:
        """Execute the job."""
        ...


class DataRefreshJob(Job):
    """Adaptive market and portfolio data extraction.

    Sleeps until the earliest due item of the adaptive scheduler (at least one
    minute after the last run, at most ``interval_hours`` so a changed
    watchlist is picked up), then fetches only what is due.
    """

    name = "data_refresh"

    def __init__(self, runtime: Runtime, interval_hours: float = 1.0) -> None:
        self.runtime = runtime
        self.interval = timedelta(hours=interval_hours)
        self._scheduler: Any = None
        self._next: datetime | None = None

    def _adaptive(self) -> Any:
        if self._scheduler is None:
            cache = getattr(self.runtime.office, "data_cache", None)
            if cache is None:
                return None
            from data.adaptive import AdaptiveScheduler

            settings = self.runtime.office.settings
            self._scheduler = AdaptiveScheduler(
                cache.db.connection,
                # Prices are refreshed at least once a day, also when the chosen bar lasts a week.
                bar_interval=min(BAR_TIMEFRAMES[settings.market.bar_timeframe], timedelta(days=1)),
                hours=settings.schedule,
            )
        return self._scheduler

    def _compute_next(self, now: datetime) -> datetime | None:
        scheduler = self._adaptive()
        cache = getattr(self.runtime.office, "data_cache", None)
        if scheduler is None or cache is None:
            return None
        from data.refresh import MARKET_KINDS, SCHEDULED_KINDS, TICKER_KINDS, discover_tickers

        try:
            return scheduler.earliest_due(
                discover_tickers(cache.db),
                [k for k in TICKER_KINDS if k in cache.providers and k in SCHEDULED_KINDS],
                [k for k in MARKET_KINDS if k in cache.providers],
                now,
            )
        except Exception:
            logger.exception("Adaptive scheduler could not compute the next extraction")
            return None

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt
        if self._next is None:
            self._next = self._compute_next(now_dt)
        target = last + self.interval
        if self._next is not None:
            target = min(target, max(self._next, last + timedelta(minutes=1)))
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        from data.refresh import SCHEDULED_KINDS

        record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.refresh_data(
                force=False, kinds=list(SCHEDULED_KINDS), scheduler=self._adaptive()
            )
        except Exception:
            logger.exception("Error executing DataRefreshJob")
        self._next = self._compute_next(now if now.tzinfo else now.replace(tzinfo=UTC))


class RetentionJob(Job):
    """Weekly DB retention cleanup and vacuum followed by size check."""

    name = "retention"

    def __init__(self, runtime: Runtime, interval_days: float = 7.0) -> None:
        self.runtime = runtime
        self.interval = timedelta(days=interval_days)

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt + self.interval
        target = last + self.interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.run_retention()
            self.runtime.office.check_db_size()
        except Exception:
            logger.exception("Error executing RetentionJob")


class MarketAnalystFixedJob(Job):
    """Fixed pre-market and macro event activations for Market Analyst."""

    name = "market_analyst_fixed"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        try:
            now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
            today = now_dt.date()
            premkt_str = getattr(self.runtime.office.settings.schedule, "premarket_open", "09:00")
            today_premkt = premarket_at(today, premkt_str)
            if now_dt < today_premkt and today.weekday() < 5:
                return today_premkt

            cal = getattr(self.runtime.office.get_env(), "calendar", None)
            return premarket_at(add_trading_days(today, 1, cal), premkt_str)
        except Exception as err:
            logger.warning("Next premarket time not computable, retrying in 30 minutes: %s", err)
            return (now if now.tzinfo else now.replace(tzinfo=UTC)) + timedelta(minutes=30)

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.ensure_fixed_market_analyst_activations()
        except Exception:
            logger.exception("Error executing MarketAnalystFixedJob")


class ExpirePendingOrdersJob(Job):
    """Expire pending orders at their deadline or end of session."""

    name = "expire_pending"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        rows = self.runtime.office.db.connection.execute(
            "SELECT id, draft_json, created_ts FROM orders WHERE approval_status = 'pending'"
        ).fetchall()
        if not rows:
            return None

        earliest: datetime | None = None
        for row in rows:
            draft = parse_draft_json(row["draft_json"])
            exp_str = draft.get("expires_at")
            if exp_str:
                try:
                    exp_dt = datetime.fromisoformat(str(exp_str).replace("Z", "+00:00"))
                    exp_dt = exp_dt if exp_dt.tzinfo else exp_dt.replace(tzinfo=UTC)
                    if earliest is None or exp_dt < earliest:
                        earliest = exp_dt
                except (ValueError, TypeError) as err:
                    logger.warning("Order expiry unparseable: %s", err)

        if earliest is not None:
            return earliest

        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        today_close = now_dt.replace(hour=20, minute=0, second=0, microsecond=0)
        if now_dt < today_close:
            return today_close
        return today_close + timedelta(days=1)

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.order_flow.expire_pending()
        except Exception:
            logger.exception("Error executing ExpirePendingOrdersJob")


_RELEASE_RETRY = timedelta(seconds=60)


class ReleaseQueuedOrdersJob(Job):
    """Release queued orders when market opens."""

    name = "release_queued"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        row = self.runtime.office.db.connection.execute(
            "SELECT id FROM orders WHERE status = 'queued' LIMIT 1"
        ).fetchone()
        if not row:
            return None

        # Queued orders are submitted to the broker immediately regardless of
        # market state (the broker holds them until the next session), so the
        # job must run as soon as possible. Never base next_run on next_open:
        # once the market opens next_open already points to the following day.
        # Retry at most once a minute so a broker outage is not hammered.
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt
        return max(now_dt, last + _RELEASE_RETRY)

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.order_flow.release_queued()
        except Exception:
            logger.exception("Error executing ReleaseQueuedOrdersJob")


class PortfolioSyncJob(Job):
    """Broker orders and portfolio snapshot kept current for the cockpit.

    Runs every 15 seconds while the market is open (``schedule`` settings), every 60 seconds otherwise.
    Also triggered immediately by broker trade updates (fill / partial fill / cancel).
    The last run is kept in memory: at this frequency a persisted ``job.ran`` event
    per run would only bloat the event log, and after a restart syncing at once is
    the right behaviour anyway.
    """

    name = "portfolio_sync"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime
        self._last_run: datetime | None = None

    def next_run(self, now: datetime) -> datetime | None:
        from data.adaptive import is_market_open

        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        if self._last_run is None:
            return now_dt
        interval = timedelta(seconds=15 if is_market_open(now_dt, self.runtime.office.settings.schedule) else 60)
        target = self._last_run + interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        self._last_run = now if now.tzinfo else now.replace(tzinfo=UTC)
        try:
            from runtime.portfolio_handlers import sync_portfolio

            sync_portfolio(self.runtime.office, self.runtime.event_log, "system:portfolio_sync")
        except Exception:
            logger.exception("Error executing PortfolioSyncJob")


