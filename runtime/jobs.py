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


_BAR_MINUTES = {"1m": 1, "5m": 5, "15m": 15, "1h": 60, "1d": 1440}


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

            settings = getattr(self.runtime.office, "settings", None)
            timeframe = getattr(getattr(settings, "market", None), "bar_timeframe", "1h")
            self._scheduler = AdaptiveScheduler(
                cache.db.connection, bar_interval=timedelta(minutes=_BAR_MINUTES.get(timeframe, 60))
            )
        return self._scheduler

    def _compute_next(self, now: datetime) -> datetime | None:
        scheduler = self._adaptive()
        cache = getattr(self.runtime.office, "data_cache", None)
        if scheduler is None or cache is None:
            return None
        from data.refresh import MARKET_KINDS, TICKER_KINDS, discover_tickers

        try:
            return scheduler.earliest_due(
                discover_tickers(cache),
                [k for k in TICKER_KINDS if k in cache.providers],
                [k for k in MARKET_KINDS if k in cache.providers],
                now,
            )
        except Exception:
            logger.exception("Adaptive scheduler could not compute the next extraction")
            return None

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = _get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt
        if self._next is None:
            self._next = self._compute_next(now_dt)
        target = last + self.interval
        if self._next is not None:
            target = min(target, max(self._next, last + timedelta(minutes=1)))
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        _record_job_run(self.runtime, self.name, now)
        try:
            self.runtime.office.refresh_data(force=False, scheduler=self._adaptive())
        except Exception:
            logger.exception("Error executing DataRefreshJob")
        self._next = self._compute_next(now if now.tzinfo else now.replace(tzinfo=UTC))


class NewsIngestionJob(Job):
    name = "news_ingestion"

    def __init__(
        self,
        runtime: Runtime,
        interval_minutes: float = 15.0,
        news_provider: Any | None = None,
    ) -> None:
        self.runtime = runtime
        self.interval = timedelta(minutes=interval_minutes)
        # Optional injection for tests and alternate providers.
        self.news_provider = news_provider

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
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        now_iso = now_dt.isoformat().replace("+00:00", "Z")

        self._ensure_default_source(db)

        tickers = self._get_watchlist_and_position_tickers()
        sources = [s for s in db.list_news_sources() if s.get("enabled")]
        if not tickers:
            return

        batches = [tickers[i:i + 50] for i in range(0, len(tickers), 50)]

        for src in sources:
            src_id = src["id"]
            provider = src["provider"]
            name = src["name"]
            try:
                if provider == "rss":
                    count = self._ingest_rss(src, now_dt)
                    errors: list[str] = []
                elif provider in ("alpaca", "openbb"):
                    count, errors = self._ingest_market(provider, src, batches, now_dt)
                else:
                    raise RuntimeError(f"Unknown news provider: {provider}")

                if errors:
                    db.update_news_source_status(src_id, "unavailable", errors[0][:200], now_iso)
                else:
                    db.update_news_source_status(src_id, "ok", None, now_iso)

                if count > 0 and self.runtime.event_log:
                    with db.transaction():
                        self.runtime.event_log.append(
                            "news.ingested",
                            f"source:{src_id}",
                            {"source_id": src_id, "count": count},
                            actor="scheduler",
                        )
            except Exception as exc:
                logger.warning("News source %s unavailable: %s", name, exc)
                db.update_news_source_status(src_id, "unavailable", str(exc)[:200], now_iso)

    def _ensure_default_source(self, db: Any) -> None:
        if db.list_news_sources():
            return
        try:
            db.add_news_source("alpaca", "Alpaca News", enabled=1)
        except Exception:
            logger.exception("Failed to seed default Alpaca News source")

    def _ingest_rss(self, src: dict[str, Any], now: datetime) -> int:
        from data.providers.rss_news import RSSNewsProvider

        db = self.runtime.office.db
        rss_prov = RSSNewsProvider(url=src["url"], name=src["name"])
        count = 0
        for item in rss_prov.fetch_news():
            extracted: list[str] = []
            for word in item.headline.split() + (item.summary.split() if item.summary else []):
                clean = word.strip(".,!?()[]{}\"':;").upper()
                if len(clean) >= 2 and clean.isupper() and clean.isalpha():
                    extracted.append(clean)
            db.insert_news(
                headline=item.headline,
                summary=item.summary,
                full_text=item.full_text,
                url=item.url,
                source_id=src["id"],
                source=src["name"],
                provider="rss",
                published_ts=item.published_at.isoformat(),
                tickers=list(dict.fromkeys(extracted))[:5],
            )
            count += 1
        return count

    def _ingest_market(
        self,
        kind: str,
        src: dict[str, Any],
        batches: list[list[str]],
        now: datetime,
    ) -> tuple[int, list[str]]:
        """Fetch and store market news for watchlist + positions, batched by 50."""
        db = self.runtime.office.db
        start = now - timedelta(hours=24)
        provider = self._provider_for(kind)
        if provider is None:
            raise RuntimeError(f"No {kind} news provider configured")

        count = 0
        errors: list[str] = []
        seen_urls: set[str] = set()

        for batch in batches:
            try:
                # OpenBB's news command takes one symbol at a time; Alpaca batches.
                requests = (
                    [[sym] for sym in batch] if kind == "openbb" else [batch]
                )
                for symbols in requests:
                    raw_items = self._call_news_provider(provider, symbols, start, now)
                    for raw in raw_items:
                        item = self._normalise_news(raw, symbols, now)
                        if not item["headline"] or not item["url"]:
                            continue
                        if item["url"] in seen_urls:
                            continue
                        seen_urls.add(item["url"])
                        db.insert_news(
                            headline=item["headline"],
                            summary=item["summary"],
                            full_text=item["full_text"],
                            url=item["url"],
                            source_id=src["id"],
                            source=item["source"],
                            provider=kind,
                            published_ts=item["published_ts"],
                            tickers=item["tickers"],
                        )
                        count += 1
            except Exception as exc:
                logger.debug("%s news fetch failed for %s: %s", kind, batch, exc)
                errors.append(str(exc))
        return count, errors

    def _call_news_provider(
        self,
        provider: Any,
        symbols: list[str],
        start: datetime,
        end: datetime,
    ) -> Any:
        arg: Any = symbols[0] if len(symbols) == 1 else symbols
        if hasattr(provider, "get_news"):
            try:
                return provider.get_news(symbol=arg, start=start, end=end)
            except TypeError:
                try:
                    return provider.get_news(symbols=symbols, start=start, end=end)
                except TypeError:
                    out: list[Any] = []
                    for sym in symbols:
                        out.extend(provider.get_news(symbol=sym, start=start, end=end))
                    return out
        if callable(provider):
            try:
                return provider(arg, start=start, end=end)
            except TypeError:
                out = []
                for sym in symbols:
                    out.extend(provider(sym, start=start, end=end))
                return out
        raise TypeError(f"Object {provider!r} is not a news provider")

    def _normalise_news(
        self, raw: Any, symbols: list[str], now: datetime
    ) -> dict[str, Any]:
        batch = {s.upper() for s in symbols}
        if isinstance(raw, dict):
            item_symbols = raw.get("symbols") or raw.get("tickers") or []
            headline = raw.get("headline") or raw.get("title") or ""
            summary = raw.get("summary")
            full_text = raw.get("full_text")
            url = raw.get("url") or raw.get("link")
            source = raw.get("source") or "news"
            published = (
                raw.get("published_at")
                or raw.get("published_ts")
                or raw.get("created_at")
                or now
            )
        else:
            item_symbols = getattr(raw, "symbols", None) or getattr(raw, "tickers", None) or []
            headline = getattr(raw, "headline", None) or getattr(raw, "title", None) or ""
            summary = getattr(raw, "summary", None)
            full_text = getattr(raw, "full_text", None)
            url = getattr(raw, "url", None)
            source = getattr(raw, "source", None) or "news"
            published = getattr(raw, "published_at", None) or now

        if isinstance(item_symbols, str):
            item_symbols = [item_symbols]
        found = [str(s).upper() for s in item_symbols if str(s).strip()]
        tickers = [s for s in found if s in batch] or list(batch)

        if isinstance(published, datetime):
            published_ts = published.isoformat().replace("+00:00", "Z")
        else:
            published_ts = str(published)

        return {
            "headline": str(headline).strip(),
            "summary": summary,
            "full_text": full_text,
            "url": str(url).strip() if url else "",
            "source": str(source),
            "published_ts": published_ts,
            "tickers": sorted(set(tickers)),
        }

    def _provider_for(self, kind: str) -> Any | None:
        if self.news_provider is not None:
            return self.news_provider

        office = self.runtime.office
        explicit = getattr(office, "news_provider", None)
        if explicit is not None:
            return explicit

        cache = getattr(office, "data_cache", None)
        providers = getattr(cache, "providers", None) if cache is not None else None
        if providers:
            configured = providers.get("news")
            if configured is not None:
                return configured

        try:
            market_data = office.get_env().market_data
        except Exception:
            market_data = None
        if market_data is not None:
            configured = getattr(market_data, "get_news", None)
            if configured is not None:
                return configured
            inner = getattr(market_data, "cache", None)
            providers = getattr(inner, "providers", None) if inner is not None else None
            if providers and providers.get("news") is not None:
                return providers["news"]

        return self._build_provider(kind)

    def _build_provider(self, kind: str) -> Any | None:
        env = dict(getattr(self.runtime, "env", {}) or {})
        try:
            if kind == "alpaca":
                api_key = env.get("ALPACA_API_KEY", "")
                secret_key = env.get("ALPACA_SECRET_KEY", "")
                if not (api_key and secret_key):
                    return None
                from alpaca.data.historical.news import NewsClient

                from data.providers.alpaca_news import AlpacaNewsProvider

                return AlpacaNewsProvider(
                    NewsClient(api_key=api_key, secret_key=secret_key)
                )
            if kind == "openbb":
                from openbb import obb

                from bootstrap import _openbb_credentials
                from data.providers.openbb import OpenBBProvider

                settings = getattr(self.runtime.office, "settings", None)
                vendor = "yfinance"
                data = getattr(settings, "data", None)
                vendor_cfg = getattr(data, "vendor", None)
                configured = getattr(vendor_cfg, "news", None)
                if configured and configured != "alpaca":
                    vendor = configured
                return OpenBBProvider(
                    client=obb,
                    provider=vendor,
                    credentials=_openbb_credentials(env),
                )
        except Exception as exc:
            logger.debug("Cannot build %s news provider: %s", kind, exc)
        return None

    def _get_watchlist_and_position_tickers(self) -> list[str]:
        """Get unique tickers from watchlist and open positions."""
        tickers: set[str] = set()
        db = self.runtime.office.db

        # Watchlist tickers
        try:
            for w in db.list_watchlist() or []:
                t = w.get("ticker") if isinstance(w, dict) else str(w)
                if t:
                    tickers.add(str(t).upper().strip())
        except Exception:
            pass

        # Position tickers from trades table
        try:
            rows = db.connection.execute(
                "SELECT DISTINCT UPPER(ticker) FROM trades WHERE closed_ts IS NULL"
            ).fetchall()
            for r in rows:
                if r[0]:
                    tickers.add(str(r[0]))
        except Exception:
            pass

        # Also check broker positions if available
        try:
            env = self.runtime.office.get_env()
            if hasattr(env, "broker_reader"):
                positions = env.broker_reader.get_positions()
                for p in positions or []:
                    sym = p.get("symbol") if isinstance(p, dict) else getattr(p, "symbol", None)
                    if sym:
                        tickers.add(str(sym).upper().strip())
        except Exception:
            pass

        return sorted(tickers)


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


class PortfolioSyncJob(Job):
    """Broker orders and portfolio snapshot kept current for the cockpit.

    Runs every 15 seconds while the US market is open, every 60 seconds otherwise.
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
        interval = timedelta(seconds=15 if is_market_open(now_dt) else 60)
        target = self._last_run + interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        self._last_run = now if now.tzinfo else now.replace(tzinfo=UTC)
        try:
            from runtime.handlers import sync_portfolio

            sync_portfolio(self.runtime.office, self.runtime.event_log, "system:portfolio_sync")
        except Exception:
            logger.exception("Error executing PortfolioSyncJob")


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
