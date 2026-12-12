"""Automatic alerts (slice S9): price, earnings, macro calendar and next_check_date tasks.

Offline, deterministic tests with fake clocks and fake bars/calendars.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

from bootstrap import build_test_office
from config.office_settings import OfficeSettings
from runtime.alert_jobs import PriceAlertJob
from runtime.calendar_alert_jobs import EarningsAlertJob, MacroAlertJob
from runtime.core import Runtime
from scheduling.tasks import TaskSource
from storage.office_db import OfficeDB


class FakeMarketData:
    """Controllable market data for alert job tests."""

    def __init__(self) -> None:
        self.bars: dict[str, list[dict]] = {}
        self.earnings: dict[str, list[dict]] = {}
        self.events: list[dict] = []

    def ohlcv(self, symbol: str, interval: str = "1h", limit: int = 100):
        return list(self.bars.get(symbol.upper(), [])[-limit:])

    def earnings_dates(self, symbol: str):
        return list(self.earnings.get(symbol.upper(), []))

    def econ_calendar(self, limit: int = 20):
        return list(self.events)


def _utc(y, m, d, h=0, mi=0, s=0) -> datetime:
    return datetime(y, m, d, h, mi, s, tzinfo=UTC)


def _iso(dt: datetime) -> str:
    return dt.isoformat().replace("+00:00", "Z")


def _make_bars(
    ticker: str,
    *,
    n: int = 20,
    base_close: float = 100.0,
    atr: float = 2.0,
    volume: float = 1000.0,
    bar_time: str = "10:00",
    day: date = date(2026, 1, 5),
) -> list[dict]:
    """Return `n` hourly bars ascending; each bar's true range ≈ atr so ATR(14) ≈ atr."""
    bars = []
    close = base_close
    for i in range(n):
        high = close + atr
        low = close - atr
        ts = datetime.combine(day, datetime.min.time(), tzinfo=UTC) + timedelta(
            days=i, hours=int(bar_time[:2]), minutes=int(bar_time[3:])
        )
        bars.append(
            {
                "ts": _iso(ts),
                "o": close,
                "h": high,
                "l": low,
                "c": close + atr * 0.5,
                "v": volume,
            }
        )
        close += atr * 0.25
    return bars


def _office_with(data: FakeMarketData, now: datetime, positions=None, watchlist=None):
    db = OfficeDB(":memory:")
    settings = OfficeSettings()
    office = build_test_office(
        db=db,
        clock=now,
        market_data=data,
        settings=settings,
    )
    if positions is not None:
        for p in positions:
            db.connection.execute(
                "INSERT OR IGNORE INTO securities (symbol, name, sector) VALUES (?, ?, ?)",
                (p["ticker"], p["ticker"], "Technology"),
            )
            cur = db.connection.execute(
                "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, created_ts) "
                "VALUES (?, 'buy', '{}', 'x', 'approved', ?, 'filled', ?)",
                (p["ticker"], f"ord-{p['ticker']}", _iso(now)),
            )
            order_id = int(cur.lastrowid)
            db.connection.execute(
                "INSERT INTO trades (ticker, entry_order_id, opened_ts, entry_price, qty, stop_price, target_price) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (p["ticker"], order_id, _iso(now), p["entry"], p["qty"], p.get("stop"), p.get("target")),
            )
    if watchlist:
        for w in watchlist:
            db.add_watchlist(w)
    return office, db, settings


def _run_job(job_cls, office, now):
    rt = Runtime(office=office)
    job = job_cls(rt)
    job.run(now)
    return office.db


def _alerts(db, source: str):
    rows = db.connection.execute(
        "SELECT id, chat, source, reason, data_json, when_ts FROM scheduled_tasks WHERE source = ?",
        (source,),
    ).fetchall()
    return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# Price alerts
# ---------------------------------------------------------------------------


def test_price_alert_move_condition():
    now = _utc(2026, 1, 5, 15, 30)
    data = FakeMarketData()
    data.bars["AAPL"] = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    # ATR(14) ≈ 4.0. Previous close = 110.0; move to 119 → move 9 >= 2*ATR(8).
    data.bars["AAPL"][-1]["c"] = 119.0
    data.bars["AAPL"][-1]["v"] = 1000.0
    office, db, _ = _office_with(data, now, watchlist=["AAPL"])
    _run_job(PriceAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_PRICE.value)
    assert len(alerts) == 1
    assert "move" in alerts[0]["reason"]


def test_price_alert_volume_condition():
    now = _utc(2026, 1, 5, 15, 30)
    data = FakeMarketData()
    bars = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    # Previous 19 bars at 10:00 have volume 1000; last bar volume 3000 >= 2*1000.
    for b in bars:
        b["v"] = 1000.0
    bars[-1]["v"] = 3000.0
    data.bars["AAPL"] = bars
    office, db, _ = _office_with(data, now, watchlist=["AAPL"])
    _run_job(PriceAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_PRICE.value)
    assert len(alerts) == 1
    assert "volume" in alerts[0]["reason"]


def test_price_alert_level_condition():
    now = _utc(2026, 1, 5, 15, 30)
    data = FakeMarketData()
    bars = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    # Close within 0.5*ATR (=1.0) of stop loss 102.0.
    bars[-1]["c"] = 102.5
    bars[-1]["v"] = 1000.0
    data.bars["AAPL"] = bars
    office, db, _ = _office_with(
        data, now, positions=[{"ticker": "AAPL", "entry": 100.0, "qty": 10, "stop": 102.0, "target": 110.0}]
    )
    _run_job(PriceAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_PRICE.value)
    assert len(alerts) == 1
    assert "within" in alerts[0]["reason"]


def test_price_alert_gap_condition():
    now = _utc(2026, 1, 5, 15, 30)
    data = FakeMarketData()
    bars = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    # Gap: open 116 vs prev close 110 → gap 6 >= 1*ATR(4).
    prev_close = bars[-2]["c"]
    bars[-1]["o"] = prev_close + 6.0
    bars[-1]["c"] = prev_close + 6.0
    bars[-1]["v"] = 1000.0
    data.bars["AAPL"] = bars
    office, db, _ = _office_with(data, now, watchlist=["AAPL"])
    _run_job(PriceAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_PRICE.value)
    assert len(alerts) == 1
    assert "gap" in alerts[0]["reason"]


def test_price_alert_multiple_conditions_merge_one_alert():
    now = _utc(2026, 1, 5, 15, 30)
    data = FakeMarketData()
    bars = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    bars[-1]["c"] = 119.0  # move condition (move 9 >= 8)
    bars[-1]["v"] = 3000.0  # volume condition
    bars[-1]["o"] = bars[-2]["c"] + 6.0  # gap condition
    data.bars["AAPL"] = bars
    office, db, _ = _office_with(data, now, positions=[{"ticker": "AAPL", "entry": 100.0, "qty": 10, "stop": 102.0}])
    _run_job(PriceAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_PRICE.value)
    assert len(alerts) == 1, f"expected one merged alert, got {len(alerts)}: {[a['reason'] for a in alerts]}"
    reason = alerts[0]["reason"]
    assert "move" in reason and "volume" in reason and "gap" in reason


def test_price_alert_cooldown_suppresses():
    now = _utc(2026, 1, 5, 15, 30)
    data = FakeMarketData()
    bars = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    bars[-1]["c"] = 119.0  # move condition fires
    bars[-1]["v"] = 1000.0
    data.bars["AAPL"] = bars
    office, db, _ = _office_with(data, now, watchlist=["AAPL"])
    # First alert.
    _run_job(PriceAlertJob, office, now)
    # Second run same bar: cooldown (3h) not elapsed -> no new alert.
    _run_job(PriceAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_PRICE.value)
    assert len(alerts) == 1


def test_price_alert_no_alert_outside_market_hours():
    # Sunday (weekend) -> outside market hours.
    now = _utc(2026, 1, 4, 15, 30)
    data = FakeMarketData()
    bars = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    bars[-1]["c"] = 110.0
    bars[-1]["v"] = 3000.0
    data.bars["AAPL"] = bars
    office, db, _ = _office_with(data, now, watchlist=["AAPL"])
    _run_job(PriceAlertJob, office, now)
    assert _alerts(db, TaskSource.ALERT_PRICE.value) == []


def test_price_alert_disabled():
    now = _utc(2026, 1, 5, 15, 30)
    data = FakeMarketData()
    bars = _make_bars("AAPL", n=20, base_close=100.0, atr=2.0)
    bars[-1]["c"] = 110.0
    bars[-1]["v"] = 1000.0
    data.bars["AAPL"] = bars
    office, db, settings = _office_with(data, now, watchlist=["AAPL"])
    settings.alerts.price.enabled = False
    office.settings = settings
    _run_job(PriceAlertJob, office, now)
    assert _alerts(db, TaskSource.ALERT_PRICE.value) == []


# ---------------------------------------------------------------------------
# Earnings alerts
# ---------------------------------------------------------------------------


def test_earnings_alert_within_window_and_positions_only():
    now = _utc(2026, 1, 5, 10, 0)
    data = FakeMarketData()
    # AAPL has earnings in 2 trading days; MSFT has earnings in 10 trading days (out of window).
    data.earnings["AAPL"] = [{"date": "2026-01-07", "reporting_time": "before market"}]
    data.earnings["MSFT"] = [{"date": "2026-01-21", "reporting_time": "after market"}]
    office, db, _ = _office_with(
        data, now,
        positions=[
            {"ticker": "AAPL", "entry": 100.0, "qty": 10},
            {"ticker": "MSFT", "entry": 100.0, "qty": 10},
        ],
    )
    _run_job(EarningsAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_EARNINGS.value)
    assert len(alerts) == 1
    assert alerts[0]["chat"] == "AAPL"
    assert "2 trading days" in alerts[0]["reason"]
    assert "before market" in alerts[0]["reason"]


def test_earnings_alert_dedupe_per_date():
    now = _utc(2026, 1, 5, 10, 0)
    data = FakeMarketData()
    data.earnings["AAPL"] = [{"date": "2026-01-07", "reporting_time": "before market"}]
    office, db, _ = _office_with(
        data, now, positions=[{"ticker": "AAPL", "entry": 100.0, "qty": 10}]
    )
    _run_job(EarningsAlertJob, office, now)
    _run_job(EarningsAlertJob, office, now)  # repeat -> dedupe
    alerts = _alerts(db, TaskSource.ALERT_EARNINGS.value)
    assert len(alerts) == 1


def test_earnings_alert_no_position_no_alert():
    now = _utc(2026, 1, 5, 10, 0)
    data = FakeMarketData()
    data.earnings["AAPL"] = [{"date": "2026-01-07", "reporting_time": "before market"}]
    office, db, _ = _office_with(data, now)  # no positions
    _run_job(EarningsAlertJob, office, now)
    assert _alerts(db, TaskSource.ALERT_EARNINGS.value) == []


# ---------------------------------------------------------------------------
# Macro calendar alerts
# ---------------------------------------------------------------------------


def test_macro_alert_filters_and_lead_time():
    now = _utc(2026, 1, 5, 10, 0)
    event_ts = _utc(2026, 1, 5, 10, 45)
    data = FakeMarketData()
    data.events = [
        {"event_id": "ev-cpi", "event_name": "CPI release", "event_ts": _iso(event_ts),
         "data_json": '{"country": "United States", "importance": "high"}'},
        {"event_id": "ev-gdp", "event_name": "GDP", "event_ts": _iso(event_ts),
         "data_json": '{"country": "Euro Area", "importance": "high"}'},  # wrong country
        {"event_id": "ev-low", "event_name": "Minor speech", "event_ts": _iso(event_ts),
         "data_json": '{"country": "United States", "importance": "low"}'},  # low importance
        {"event_id": "ev-other", "event_name": "Unrelated event", "event_ts": _iso(event_ts),
         "data_json": '{"country": "United States", "importance": "high"}'},  # no keyword
    ]
    office, db, _ = _office_with(data, now)
    _run_job(MacroAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_CALENDAR.value)
    assert len(alerts) == 1
    assert alerts[0]["chat"] == "Macro"
    # Scheduled 30 minutes before the event.
    assert alerts[0]["when_ts"] == _iso(event_ts - timedelta(minutes=30))


def test_macro_alert_dedupe_per_event():
    now = _utc(2026, 1, 5, 10, 0)
    event_ts = _utc(2026, 1, 5, 10, 45)
    data = FakeMarketData()
    data.events = [
        {"event_id": "ev-cpi", "event_name": "CPI release", "event_ts": _iso(event_ts),
         "data_json": '{"country": "United States", "importance": "high"}'},
    ]
    office, db, _ = _office_with(data, now)
    _run_job(MacroAlertJob, office, now)
    _run_job(MacroAlertJob, office, now)
    alerts = _alerts(db, TaskSource.ALERT_CALENDAR.value)
    assert len(alerts) == 1


# ---------------------------------------------------------------------------
# next_check_date task
# ---------------------------------------------------------------------------


def test_next_check_date_creates_agent_task():
    now = _utc(2026, 1, 5, 10, 0)
    office, db, settings = _office_with(FakeMarketData(), now)
    task_id = office.ensure_next_check_task("AAPL", "2026-01-07", note="Check after earnings")
    assert task_id is not None
    row = db.get_scheduled_task(task_id)
    assert row is not None
    assert row["source"] == TaskSource.AGENT.value
    assert row["chat"] == "AAPL"
    assert row["when_ts"].startswith("2026-01-07")
    # Dedupe: same ticker/date returns existing id.
    again = office.ensure_next_check_task("AAPL", "2026-01-07")
    assert again == task_id


def test_cycle_end_schedules_thesis_next_check_date():
    """A cycle closing on a ticker whose thesis has next_check_date enqueues that check."""
    from types import SimpleNamespace

    from workflows.cycle import CycleRunner

    now = _utc(2026, 1, 5, 10, 0)
    _, db, _ = _office_with(FakeMarketData(), now)
    db.set_ticker_state("AAPL", {"thesis": {"next_check_date": "2026-01-08"}})
    runner = CycleRunner.__new__(CycleRunner)
    runner.db = db
    runner.event_log = None
    runner.ticker = "AAPL"
    runner.min_trading_days = 1
    runner.max_trading_days = 20
    runner.env = SimpleNamespace(calendar=None)
    runner.get_now = lambda: now
    runner.get_now_iso = lambda: now.isoformat().replace("+00:00", "Z")
    runner._ensure_future_scheduled_task()
    rows = db.connection.execute(
        "SELECT when_ts, source FROM scheduled_tasks WHERE chat = 'AAPL' AND status = 'pending'"
    ).fetchall()
    assert [(r["when_ts"][:10], r["source"]) for r in rows] == [("2026-01-08", TaskSource.AGENT.value)]


def test_next_check_date_none_returns_none():
    now = _utc(2026, 1, 5, 10, 0)
    office, _, _ = _office_with(FakeMarketData(), now)
    assert office.ensure_next_check_task("AAPL", None) is None


# ---------------------------------------------------------------------------
# Settings schema entries
# ---------------------------------------------------------------------------


def test_alert_settings_schema_entries():
    settings = OfficeSettings()
    assert settings.alerts.price.enabled is True
    assert settings.alerts.price.atr_k == 2.0
    assert settings.alerts.price.volume_multiplier == 2.0
    assert settings.alerts.price.volume_sessions == 20
    assert settings.alerts.price.level_distance_d == 0.5
    assert settings.alerts.price.gap_g == 1.0
    assert settings.alerts.price.cooldown_hours == 3
    assert settings.alerts.earnings.enabled is True
    assert settings.alerts.earnings.window_days == 3
    assert settings.alerts.calendar.enabled is True
    assert settings.alerts.calendar.countries == "United States"
    assert settings.alerts.calendar.importance_min == "high"
    assert settings.alerts.calendar.lead_minutes == 30


def test_settings_schema_has_alert_keys():
    from config.settings_store import SETTINGS_SCHEMA
    for key in (
        "alerts.price.enabled",
        "alerts.price.atr_k",
        "alerts.price.volume_multiplier",
        "alerts.price.volume_sessions",
        "alerts.price.level_distance_d",
        "alerts.price.gap_g",
        "alerts.price.cooldown_hours",
        "alerts.earnings.enabled",
        "alerts.earnings.window_days",
        "alerts.calendar.enabled",
        "alerts.calendar.countries",
        "alerts.calendar.importance_min",
        "alerts.calendar.keywords",
        "alerts.calendar.lead_minutes",
    ):
        assert key in SETTINGS_SCHEMA, key
        meta = SETTINGS_SCHEMA[key]
        assert meta["section"] == "alerts"
        assert meta["apply"] == "live"


def test_market_hours_use_exchange_timezone():
    from config.office_settings import OfficeSettings
    from runtime.alert_jobs import _market_hours_open

    settings = OfficeSettings()
    # 10:30 UTC = 05:30 New York: closed. 15:30 UTC = 10:30 New York: open.
    assert not _market_hours_open(_utc(2026, 1, 5, 10, 30), settings)
    assert _market_hours_open(_utc(2026, 1, 5, 15, 30), settings)
