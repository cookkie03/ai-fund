"""Automatic alert jobs on prices: single tickers, and shocks of the whole market."""

from __future__ import annotations

import logging
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

from analysis.indicators import average_true_range
from config.defaults import BAR_TIMEFRAMES, MARKET_SHOCK_THRESHOLDS
from config.office_settings import OfficeSettings
from data.price_window import parse_ts
from runtime.jobs import Job, get_last_run, record_job_run
from scheduling.tasks import TaskSource

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)

_WEEKEND = (5, 6)
_FRIDAY = 4

# The session's last bar closes with the market: the job may start this much later and still evaluate it.
_LAST_BAR_GRACE = timedelta(minutes=15)

# The last hourly bar must have started this recently: one hour, plus the delay of a free vendor.
_MAX_PRICE_AGE = timedelta(minutes=90)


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
        last = get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt
        settings = self.runtime.office.settings
        return max(_next_bar_close(last, settings, BAR_TIMEFRAMES[settings.market.bar_timeframe]), now_dt)

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        self._run(now)

    def _run(self, now: datetime) -> None:
        office = self.runtime.office
        settings = office.settings.alerts.price
        if not settings.enabled:
            return
        if not _session_bar_can_close(now, office.settings):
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
            logger.warning("Could not read broker positions for price alerts", exc_info=True)
        try:
            for w in db.list_watchlist() or []:
                t = w.get("ticker") if isinstance(w, dict) else str(w)
                if t:
                    tickers.add(str(t).upper().strip())
        except Exception:
            logger.warning("Could not read watchlist for price alerts", exc_info=True)
        # Held positions from open trades (authoritative when the broker reader is empty).
        try:
            tickers.update(db.open_trade_tickers())
        except Exception as err:
            logger.warning("Open trades unreadable for price alerts: %s", err)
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
        # The cached bars can be a few minutes old, from before this close: ask the vendor for the bar that has just closed.
        cache = self.runtime.office.data_cache
        if cache is not None and cache.get("prices_ohlcv", key=ticker, interval=interval, force=True).stale:
            logger.warning("Price alert of %s skipped: its %s bars could not be refreshed", ticker, interval)
            return
        bars = list(market_data.ohlcv(ticker, interval=interval, limit=300) or [])
        bars = [b for b in bars if _bar_end(b, self.runtime.office.settings) <= now]
        if len(bars) < 2:
            return
        prev, cur = bars[-2], bars[-1]
        prev_close = _to_dec(prev.get("c"))
        earlier_sessions = [b for b in bars if str(b["ts"])[:10] < str(cur["ts"])[:10]]
        session_ref = _to_dec(earlier_sessions[-1].get("c")) if earlier_sessions else prev_close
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

        # Condition 1: move since the previous session's close >= k·ATR(14).
        move = abs(close - session_ref)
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
        deferred_entry = None if levels else self._deferred_entry(db, ticker)
        if deferred_entry is not None and abs(close - deferred_entry) <= level_d * atr:
            fired.append(f"price {close:.2f} near {deferred_entry:.2f}, the entry of the buy you deferred")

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

    def _deferred_entry(self, db: Any, ticker: str) -> Decimal | None:
        """Entry price of the ticker's last proposal, when it is a buy the Portfolio Manager deferred."""
        row = db.connection.execute(
            "SELECT status, proposed_entry FROM proposals WHERE UPPER(ticker) = UPPER(?) ORDER BY id DESC LIMIT 1",
            (ticker,),
        ).fetchone()
        if row is None or row["status"] != "deferred" or row["proposed_entry"] is None:
            return None
        return _to_dec(row["proposed_entry"])


class MarketShockJob(Job):
    """Wakes the Market Analyst when the whole market moves sharply (``MARKET_SHOCK_THRESHOLDS``).

    Every hour of the session it compares SPY and TLT with the previous close. Each fund wakes the
    agent once a day, and once more if the move doubles.
    """

    name = "alert_market"

    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime

    def next_run(self, now: datetime) -> datetime | None:
        last = get_last_run(self.runtime, self.name)
        if last is None:
            return now
        return max(_next_bar_close(last, self.runtime.office.settings, timedelta(hours=1)), now)

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        settings = self.runtime.office.settings
        if self.runtime.office.data_cache is None or not _session_bar_can_close(now, settings):
            return
        today = now.astimezone(ZoneInfo(settings.schedule.timezone)).date().isoformat()
        for fund, threshold in MARKET_SHOCK_THRESHOLDS.items():
            try:
                move = self._move(fund, today, now)
            except Exception as err:
                self._report(fund, today, err)
                continue
            level = int(min(abs(move) // threshold, 2))  # 1 from the threshold, 2 from its double
            if level > self._level_already_alerted(fund, today):
                self._wake_market_analyst(fund, today, now, move, level)

    def _move(self, fund: str, today: str, now: datetime) -> Decimal:
        """Change from the previous close (0.02 = +2%); raises when a price is missing or old."""
        cache = self.runtime.office.data_cache
        hourly = cache.get("prices_ohlcv", key=fund, interval="1h", force=True)
        if hourly.stale:
            raise RuntimeError(f"prices not refreshed: {hourly.error}")
        if not hourly or now - parse_ts(hourly[-1]["ts"]) > _MAX_PRICE_AGE:
            raise RuntimeError("no recent price")
        earlier_bars = [bar for bar in hourly if bar["ts"][:10] < today]
        if not earlier_bars:
            raise RuntimeError("no previous session")
        last_bar = earlier_bars[-1]
        daily = cache.get("prices_ohlcv", key=fund, interval="1d")
        if daily.stale:
            raise RuntimeError(f"previous close not refreshed: {daily.error}")
        closes = {bar["ts"][:10]: bar["c"] for bar in daily}
        # Yahoo sometimes skips a day: the last hourly bar of that session ends close to the official close.
        previous_close = closes.get(last_bar["ts"][:10], last_bar["c"])
        return _to_dec(hourly[-1]["c"]) / _to_dec(previous_close) - 1

    def _level_already_alerted(self, fund: str, today: str) -> int:
        """Highest level that woke the agent today, read from the DB: a restart does not reset it."""
        alerts = self.runtime.office.db.scheduled_task_data(TaskSource.ALERT_MARKET.value, f'%"day": "{today}"%')
        return max((a["level"] for a in alerts if a["fund"] == fund), default=0)

    def _wake_market_analyst(self, fund: str, today: str, now: datetime, move: Decimal, level: int) -> None:
        office = self.runtime.office
        reason = f"Market shock: {fund} {move:+.1%} from the previous close"
        with office.db.transaction():
            task_id = office.db.enqueue_scheduled_task(
                agent="market_analyst",
                chat="Macro",
                when_ts=now.isoformat().replace("+00:00", "Z"),
                source=TaskSource.ALERT_MARKET.value,
                reason=reason,
                data={"fund": fund, "day": today, "move": f"{move:+.2%}", "level": level},
            )
            self.runtime.event_log.append(
                type="task.enqueued",
                subject=f"task:{task_id}",
                payload={"task_id": task_id, "source": TaskSource.ALERT_MARKET.value, "reason": reason},
                actor="scheduler",
            )

    def _report(self, fund: str, today: str, error: Exception) -> None:
        """Say in the inbox, once a day per fund, that a shock would go unnoticed."""
        office = self.runtime.office
        logger.warning("Market shock check of %s not possible: %s", fund, error)
        try:
            if not office.order_flow.is_market_open():
                return  # holiday or early close: there is no price to expect
        except Exception:
            logger.exception("Broker clock unreadable: the missing price is reported anyway")
        title = f"Market shock check of {fund} not possible on {today}"
        if not office.db.has_inbox_error(title):
            office.db.add_inbox("error", f"{title}: {error}")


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


def _session_hours(day: date, settings: OfficeSettings) -> tuple[datetime, datetime]:
    """Open and close of the market on `day`, in the exchange's time zone (schedule.timezone)."""
    zone = ZoneInfo(settings.schedule.timezone)
    opening = time.fromisoformat(settings.schedule.market_open)
    closing = time.fromisoformat(settings.schedule.market_close)
    return datetime.combine(day, opening, zone), datetime.combine(day, closing, zone)


def _market_hours_open(now: datetime, settings: OfficeSettings) -> bool:
    """True when `now` falls inside the configured market session on a weekday (holidays ignored)."""
    if now.utcoffset() is None:
        now = now.replace(tzinfo=UTC)
    day = now.astimezone(ZoneInfo(settings.schedule.timezone)).date()
    session_open, session_close = _session_hours(day, settings)
    return day.weekday() not in _WEEKEND and session_open <= now <= session_close


def _session_bar_can_close(now: datetime, settings: OfficeSettings) -> bool:
    """True during the session and just after it, when its last bar closes."""
    return _market_hours_open(now, settings) or _market_hours_open(now - _LAST_BAR_GRACE, settings)


def _next_bar_close(after: datetime, settings: OfficeSettings, interval: timedelta) -> datetime:
    """First bar close later than `after`: 1h bars from 9:30 close at 10:30 ... 15:30 and 16:00.

    Daily bars close with the session, weekly bars with Friday's session.
    """
    weekly = interval > timedelta(days=1)
    day = after.astimezone(ZoneInfo(settings.schedule.timezone)).date()
    while True:
        session_open, session_close = _session_hours(day, settings)
        is_bar_day = day.weekday() == _FRIDAY if weekly else day.weekday() not in _WEEKEND
        if is_bar_day and after < session_close:
            bar_close = session_open + interval
            while bar_close <= after:
                bar_close += interval
            return min(bar_close, session_close).astimezone(UTC)
        day += timedelta(days=1)


def _bar_end(bar: dict[str, Any], settings: OfficeSettings) -> datetime:
    """When a bar is complete: one interval after its start, or at the session close if that comes first.

    A weekly bar is complete at the close of its Friday.
    """
    interval = BAR_TIMEFRAMES[settings.market.bar_timeframe]
    start = datetime.fromisoformat(str(bar["ts"]).replace("Z", "+00:00"))
    if start.tzinfo is None:
        start = start.replace(tzinfo=UTC)
    last_day = start.date()
    if interval > timedelta(days=1):
        last_day += timedelta(days=_FRIDAY - last_day.weekday())
    _, session_close = _session_hours(last_day, settings)
    end = start + interval
    # A bar outside regular hours starts after the close: the session does not cut it.
    return min(end, session_close) if start < session_close else end


def _bar_time(bar: dict[str, Any]) -> str:
    ts = str(bar.get("ts", ""))
    return ts[11:16]  # HH:MM


def _to_dec(value: Any) -> Decimal:
    return Decimal(str(value)) if value is not None else Decimal("0")
