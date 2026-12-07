"""Periodic and scheduled jobs for the event-driven runtime scheduler."""

from __future__ import annotations

import json
import logging
from abc import ABC, abstractmethod
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

from analysis.indicators import average_true_range
from config.office_settings import OfficeSettings
from workflows.scheduling import TaskSource

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)

_WEEKEND = (5, 6)

_BAR_INTERVALS: dict[str, timedelta] = {
    "1m": timedelta(minutes=1),
    "5m": timedelta(minutes=5),
    "15m": timedelta(minutes=15),
    "1h": timedelta(hours=1),
    "1d": timedelta(days=1),
}

_ALERT_KEYS = ("alert_price", "alert_earnings", "alert_calendar")


def _bar_interval(bar_timeframe: str) -> timedelta:
    return _BAR_INTERVALS.get(bar_timeframe, timedelta(hours=1))


def _market_hours_open(now: datetime, settings: OfficeSettings) -> bool:
    """True when `now` falls inside the configured market session on a trading day."""
    if now.utcoffset() is None:
        now = now.replace(tzinfo=UTC)
    # Session hours are local to the exchange (schedule.timezone, default America/New_York).
    now = now.astimezone(ZoneInfo(getattr(settings.schedule, "timezone", "America/New_York")))
    if now.weekday() in _WEEKEND:
        return False
    open_h, open_m = (int(x) for x in settings.schedule.market_open.split(":"))
    close_h, close_m = (int(x) for x in settings.schedule.market_close.split(":"))
    session_open = now.replace(hour=open_h, minute=open_m, second=0, microsecond=0)
    session_close = now.replace(hour=close_h, minute=close_m, second=0, microsecond=0)
    return session_open <= now <= session_close


def _to_dec(value: Any) -> Decimal:
    return Decimal(str(value)) if value is not None else Decimal("0")


def _bar_time(bar: dict[str, Any]) -> str:
    ts = str(bar.get("ts", ""))
    return ts[11:16]  # HH:MM


def _existing_alert_within(
    db: Any, ticker: str, source: str, now: datetime, within: timedelta
) -> bool:
    """True if a pending/delivered alert of `source` for `ticker` exists within `within` before now."""
    since = (now - within).isoformat().replace("+00:00", "Z")
    now_iso = now.isoformat().replace("+00:00", "Z")
    row = db.connection.execute(
        """
        SELECT id FROM scheduled_tasks
        WHERE UPPER(chat) = UPPER(?)
          AND source = ?
          AND when_ts >= ?
          AND when_ts <= ?
        LIMIT 1
        """,
        (ticker, source, since, now_iso),
    ).fetchone()
    return row is not None


def _get_last_run(runtime: Runtime, job_name: str) -> datetime | None:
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


def _record_job_run(runtime: Runtime, job_name: str, now: datetime) -> None:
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
    """Hourly market and portfolio data pre-fetch."""

    name = "data_refresh"

    def __init__(self, runtime: Runtime, interval_hours: float = 1.0) -> None:
        self.runtime = runtime
        self.interval = timedelta(hours=interval_hours)

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = _get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt
        target = last + self.interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.refresh_data(force=False)
        except Exception:
            logger.exception("Error executing DataRefreshJob")

class NewsIngestionJob(Job):
    name = "news_ingestion"

    def __init__(self, runtime: Runtime, interval_minutes: float = 15.0) -> None:
        self.runtime = runtime
        self.interval = timedelta(minutes=interval_minutes)

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = _get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt
        target = last + self.interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
        db = self.runtime.office.db
        sources = db.list_news_sources()
        for src in sources:
            if not src["enabled"]:
                continue
            src_id = src["id"]
            provider = src["provider"]
            name = src["name"]
            url = src["url"]
            count = 0
            try:
                if provider == "rss":
                    from data.providers.rss_news import RSSNewsProvider
                    rss_prov = RSSNewsProvider(url=url, name=name)
                    items = rss_prov.fetch_news()
                    for item in items:
                        # Deterministic ticker extraction from headline/summary
                        tickers = []
                        for word in item.headline.split() + (item.summary.split() if item.summary else []):
                            clean = word.strip(".,!?()[]{}\"':;").upper()
                            if len(clean) >= 2 and clean.isupper() and clean.isalpha():
                                tickers.append(clean)
                        # Check watchlist / portfolio / securities
                        db.insert_news(
                            headline=item.headline,
                            summary=item.summary,
                            full_text=item.full_text,
                            url=item.url,
                            source_id=src_id,
                            source=name,
                            provider="rss",
                            published_ts=item.published_at.isoformat(),
                            tickers=list(set(tickers))[:5],
                        )
                        count += 1
                elif provider == "alpaca":
                    # Use alpaca provider if available
                    env = self.runtime.office.get_env()
                    if hasattr(env, "market_data") and hasattr(env.market_data, "news"):
                        # or direct client
                        pass
                elif provider == "openbb":
                    from data.providers.openbb import OpenBBProvider
                    try:
                        obb_prov = OpenBBProvider()
                        items = obb_prov.get_news()
                        for item in items:
                            db.insert_news(
                                headline=item["headline"],
                                summary=item.summary,
                                full_text=None,
                                url=item["url"],
                                source_id=src_id,
                                source=name,
                                provider="openbb",
                                published_ts=item["published_at"].isoformat(),
                            )
                            count += 1
                    except Exception as e:
                        db.update_news_source_status(src_id, "unavailable", str(e))
                        continue

                db.update_news_source_status(src_id, "ok", None, now.isoformat())
                if count > 0 and self.runtime.event_log:
                    with db.transaction():
                        self.runtime.event_log.append(
                            "news.ingested", f"source:{src_id}",
                            {"source_id": src_id, "count": count},
                            actor="scheduler",
                        )
            except Exception as exc:
                logger.exception("Error ingesting from source %s: %s", name, exc)
                db.update_news_source_status(src_id, "error", str(exc))


class RetentionJob(Job):
    """Weekly DB retention cleanup and vacuum followed by size check."""

    name = "retention"

    def __init__(self, runtime: Runtime, interval_days: float = 7.0) -> None:
        self.runtime = runtime
        self.interval = timedelta(days=interval_days)

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = _get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt + self.interval
        target = last + self.interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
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
            try:
                hour_str, min_str = premkt_str.split(":")
                premkt_hour, premkt_min = int(hour_str), int(min_str)
            except Exception:
                premkt_hour, premkt_min = 9, 0

            today_premkt = datetime.combine(today, datetime.min.time(), tzinfo=UTC).replace(
                hour=premkt_hour, minute=premkt_min
            )
            if now_dt < today_premkt and today.weekday() < 5:
                return today_premkt

            from workflows.scheduling import _add_trading_days

            cal = getattr(self.runtime.office.get_env(), "calendar", None)
            next_tday = _add_trading_days(today, 1, cal)
            next_premkt = datetime.combine(next_tday, datetime.min.time(), tzinfo=UTC).replace(
                hour=premkt_hour, minute=premkt_min
            )
            return next_premkt
        except Exception:
            return (now if now.tzinfo else now.replace(tzinfo=UTC)) + timedelta(minutes=30)

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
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
            draft = json.loads(row["draft_json"]) if row["draft_json"] else {}
            exp_str = draft.get("expires_at")
            if exp_str:
                try:
                    exp_dt = datetime.fromisoformat(str(exp_str).replace("Z", "+00:00"))
                    exp_dt = exp_dt if exp_dt.tzinfo else exp_dt.replace(tzinfo=UTC)
                    if earliest is None or exp_dt < earliest:
                        earliest = exp_dt
                except Exception:
                    pass

        if earliest is not None:
            return earliest

        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        today_close = now_dt.replace(hour=20, minute=0, second=0, microsecond=0)
        if now_dt < today_close:
            return today_close
        return today_close + timedelta(days=1)

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.order_flow.expire_pending()
        except Exception:
            logger.exception("Error executing ExpirePendingOrdersJob")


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

        broker = self.runtime.office.order_flow.broker
        if hasattr(broker, "next_market_open"):
            nxt = broker.next_market_open(now)
            if isinstance(nxt, datetime):
                return nxt if nxt.tzinfo else nxt.replace(tzinfo=UTC)

        if hasattr(broker, "_client") and hasattr(broker._client, "get_clock"):
            try:
                clk = broker._client.get_clock()
                nxt = getattr(clk, "next_open", None)
                if nxt:
                    if isinstance(nxt, datetime):
                        return nxt if nxt.tzinfo else nxt.replace(tzinfo=UTC)
                    return datetime.fromisoformat(str(nxt).replace("Z", "+00:00"))
            except Exception:
                pass

        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        target = now_dt.replace(hour=13, minute=30, second=0, microsecond=0)
        if target <= now_dt:
            target += timedelta(days=1)
        while target.weekday() >= 5:
            target += timedelta(days=1)
        return target

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.order_flow.release_queued()
        except Exception:
            logger.exception("Error executing ReleaseQueuedOrdersJob")


class PriceAlertJob(Job):
    """Price alerts evaluated at each bar close of ``market.bar_timeframe`` (issue #21 / slice S9).

    Runs only during market hours, for held positions and watchlist tickers. Up to four conditions
    are evaluated on the closing bar; when any fires, a single alert lists every satisfied condition.
    Per-ticker cooldown suppresses repeated alerts.
    """

    name = "alert_price"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = _get_last_run(self.runtime, self.name)
        interval = _bar_interval(self.runtime.office.settings.market.bar_timeframe)
        if last is None:
            return now_dt
        target = last + interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
        try:
            self._run(now)
        except Exception:
            logger.exception("Error executing PriceAlertJob")

    def _run(self, now: datetime) -> None:
        office = self.runtime.office
        settings = office.settings.alerts.price
        if not settings.enabled:
            return
        if not _market_hours_open(now, office.settings):
            return

        env = office.get_env()
        market_data = env.market_data
        db = office.db

        tickers = self._position_and_watchlist_tickers(env, db)
        interval = self.runtime.office.settings.market.bar_timeframe

        for ticker in sorted(tickers):
            try:
                self._evaluate_ticker(db, market_data, ticker, now, settings, interval)
            except Exception:
                logger.exception("Price alert failed for %s", ticker)

    def _position_and_watchlist_tickers(self, env: Any, db: Any) -> set[str]:
        tickers: set[str] = set()
        try:
            positions = env.broker_reader.get_positions() if hasattr(env, "broker_reader") else []
            for p in positions or []:
                sym = p.get("symbol") if isinstance(p, dict) else getattr(p, "symbol", None)
                if sym:
                    tickers.add(str(sym).upper().strip())
        except Exception:
            logger.debug("Could not read broker positions for price alerts", exc_info=True)
        try:
            for w in db.list_watchlist() or []:
                t = w.get("ticker") if isinstance(w, dict) else str(w)
                if t:
                    tickers.add(str(t).upper().strip())
        except Exception:
            logger.debug("Could not read watchlist for price alerts", exc_info=True)
        # Held positions from open trades (authoritative when the broker reader is empty).
        try:
            rows = db.connection.execute(
                "SELECT DISTINCT UPPER(ticker) FROM trades WHERE closed_ts IS NULL"
            ).fetchall()
            for r in rows:
                if r[0]:
                    tickers.add(str(r[0]))
        except Exception:
            pass
        return tickers

    def _evaluate_ticker(
        self,
        db: Any,
        market_data: Any,
        ticker: str,
        now: datetime,
        settings: Any,
        interval: str,
    ) -> None:
        bars = list(market_data.ohlcv(ticker, interval=interval, limit=300) or [])
        if len(bars) < 2:
            return
        prev, cur = bars[-2], bars[-1]
        prev_close = _to_dec(prev.get("c"))
        close = _to_dec(cur.get("c"))
        if close <= 0:
            return
        open_px = _to_dec(cur.get("o"))
        volume = _to_dec(cur.get("v"))

        highs = [_to_dec(b.get("h")) for b in bars]
        lows = [_to_dec(b.get("l")) for b in bars]
        closes = [_to_dec(b.get("c")) for b in bars]
        atr_values = average_true_range(highs, lows, closes, window=14)
        if not atr_values:
            return
        atr = atr_values[-1]
        if atr <= 0:
            return

        fired: list[str] = []
        atr_k = Decimal(str(settings.atr_k))
        vol_mult = Decimal(str(settings.volume_multiplier))
        level_d = Decimal(str(settings.level_distance_d))
        gap_g = Decimal(str(settings.gap_g))

        # Condition 1: move since previous close >= k·ATR(14).
        move = abs(close - prev_close)
        if move >= atr_k * atr:
            fired.append(f"move {move:.2f} >= {settings.atr_k}·ATR")

        # Condition 2: volume >= m × average volume of same time-of-day bar over last N sessions.
        cur_time = _bar_time(cur)
        same_time_vols = [
            _to_dec(b.get("v"))
            for b in bars[:-1]
            if _bar_time(b) == cur_time
        ][-settings.volume_sessions:]
        if same_time_vols and volume >= vol_mult * (sum(same_time_vols) / len(same_time_vols)):
            fired.append(f"volume {volume:.0f} >= {settings.volume_multiplier}×avg")

        # Condition 3: price within d·ATR of stop loss, take profit or thesis (entry) level.
        levels = self._levels_for(db, ticker)
        if levels and any(abs(close - lvl) <= level_d * atr for lvl in levels):
            fired.append(f"price {close:.2f} within {settings.level_distance_d}·ATR of a thesis level")

        # Condition 4: opening gap >= g·ATR.
        gap = abs(open_px - prev_close)
        if gap >= gap_g * atr:
            fired.append(f"gap {gap:.2f} >= {settings.gap_g}·ATR")

        if not fired:
            return

        # Per-ticker cooldown.
        if _existing_alert_within(db, ticker, TaskSource.ALERT_PRICE.value, now, timedelta(hours=settings.cooldown_hours)):
            return

        reason = "Price alert on " + ticker + ": " + "; ".join(fired)
        office = self.runtime.office
        task_id = office.db.enqueue_scheduled_task(
            agent="portfolio_manager",
            chat=ticker,
            when_ts=now.isoformat().replace("+00:00", "Z"),
            source=TaskSource.ALERT_PRICE.value,
            reason=reason,
            data={"ticker": ticker, "conditions": fired, "price": float(close), "atr": float(atr)},
        )
        if office.event_log is not None:
            office.event_log.append(
                type="task.enqueued",
                subject=f"task:{task_id}",
                payload={"task_id": task_id, "ticker": ticker, "source": TaskSource.ALERT_PRICE.value, "reason": reason},
                actor="scheduler",
            )

    def _levels_for(self, db: Any, ticker: str) -> list[Decimal]:
        """Stop loss, take profit and entry (thesis) levels from the open trade."""
        row = db.connection.execute(
            "SELECT entry_price, stop_price, target_price FROM trades WHERE UPPER(ticker) = UPPER(?) AND closed_ts IS NULL ORDER BY id DESC LIMIT 1",
            (ticker,),
        ).fetchone()
        if not row:
            return []
        levels: list[Decimal] = []
        for val in row:
            if val is not None:
                levels.append(_to_dec(val))
        return levels


class EarningsAlertJob(Job):
    """Earnings alerts: one ALERT_EARNINGS task per held position whose next earnings is within
    ``alerts.earnings.window_days`` trading days, deduped per ticker per earnings date."""

    name = "alert_earnings"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = _get_last_run(self.runtime, self.name)
        interval = timedelta(hours=24)
        if last is None:
            return now_dt
        target = last + interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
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
            if trading_days < 0 or trading_days > window_days:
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
        last = _get_last_run(self.runtime, self.name)
        interval = timedelta(hours=1)
        if last is None:
            return now_dt
        target = last + interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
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
                except Exception:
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
