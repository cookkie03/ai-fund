"""PortfolioSyncJob (Fix C): 15s interval market open / 60s closed, and immediate
sync triggered by broker trade updates."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from bootstrap import build_test_office
from config.office_settings import OfficeSettings
from runtime.core import Runtime
from runtime.events import EventBus, EventLog
from runtime.jobs import PortfolioSyncJob
from runtime.portfolio_handlers import sync_portfolio
from storage.office_db import OfficeDB


def _make_runtime(db: OfficeDB, now: datetime):
    settings = OfficeSettings(max_parallel=3)
    bus = EventBus()
    event_log = EventLog(db=db, bus=bus)
    office = build_test_office(
        db=db,
        settings=settings,
        clock=lambda: now,
        event_log=event_log,
    )
    rt = Runtime(office=office)
    job = PortfolioSyncJob(rt)
    return rt, job


def test_next_run_15s_when_market_open(tmp_path, monkeypatch):
    """next_run is now+15s when the market is open."""
    import data.adaptive as adaptive

    monkeypatch.setattr(adaptive, "is_market_open", lambda n, hours: True)

    db = OfficeDB(tmp_path / "sync_open.db")
    # 2026-06-01 is a Monday; 14:30 UTC = 10:30 ET (regular session).
    now = datetime(2026, 6, 1, 14, 30, 0, tzinfo=UTC)
    rt, job = _make_runtime(db, now)

    # Record a run at now: next run is now + 15s.
    job._last_run = now
    nxt = job.next_run(now + timedelta(seconds=10))
    assert nxt == now + timedelta(seconds=15)


def test_next_run_60s_when_market_closed(tmp_path, monkeypatch):
    """next_run is now+60s when the market is closed."""
    import data.adaptive as adaptive

    monkeypatch.setattr(adaptive, "is_market_open", lambda n, hours: False)

    db = OfficeDB(tmp_path / "sync_closed.db")
    now = datetime(2026, 6, 6, 10, 30, 0, tzinfo=UTC)  # Saturday: market closed
    rt, job = _make_runtime(db, now)

    job._last_run = now
    nxt = job.next_run(now + timedelta(seconds=10))
    assert nxt == now + timedelta(seconds=60)


def test_trade_update_triggers_immediate_sync(tmp_path):
    """The trade-update path (apply broker update, then sync portfolio immediately)
    runs sync_portfolio with the broker-trade-update actor."""
    db = OfficeDB(tmp_path / "sync_trade.db")
    now = datetime(2026, 6, 1, 14, 30, 0, tzinfo=UTC)
    settings = OfficeSettings(max_parallel=3)
    bus = EventBus()
    event_log = EventLog(db=db, bus=bus)

    from tests.fakes.bracket_broker import FakeBracketBroker

    broker = FakeBracketBroker()
    office = build_test_office(
        db=db,
        settings=settings,
        clock=lambda: now,
        event_log=event_log,
        broker=broker,
    )

    # This mirrors _on_trade_update wired in Runtime.from_settings:
    # apply_broker_update then sync_portfolio immediately.
    update = {"event": "fill", "order_id": "42", "side": "buy", "symbol": "AAPL"}
    office.order_flow.apply_broker_update(update)
    sync_portfolio(office, event_log, "system:broker_trade_update")

    events = db.connection.execute(
        "SELECT actor FROM events WHERE type = 'portfolio.synced' ORDER BY id DESC LIMIT 1"
    ).fetchall()
    assert events and events[0]["actor"] == "system:broker_trade_update"


def test_portfolio_sync_job_run_emits_synced_event(tmp_path):
    """PortfolioSyncJob.run calls sync_portfolio, which emits portfolio.synced."""
    db = OfficeDB(tmp_path / "sync_run.db")
    now = datetime(2026, 6, 1, 14, 30, 0, tzinfo=UTC)
    rt, job = _make_runtime(db, now)

    job._last_run = now
    job.run(now)

    events = db.connection.execute(
        "SELECT type FROM events WHERE type = 'portfolio.synced' ORDER BY id DESC LIMIT 1"
    ).fetchall()
    assert len(events) == 1


def test_portfolio_sync_writes_only_when_the_broker_state_changes(tmp_path):
    """At a 15 s cadence an unchanged portfolio must not add snapshots or events."""
    db = OfficeDB(tmp_path / "sync_unchanged.db")
    now = datetime(2026, 6, 1, 14, 30, 0, tzinfo=UTC)
    rt, job = _make_runtime(db, now)

    job.run(now)
    job.run(now + timedelta(seconds=15))
    job.run(now + timedelta(seconds=30))

    snapshots = db.connection.execute("SELECT COUNT(*) FROM portfolio_snapshots").fetchone()[0]
    synced = db.connection.execute(
        "SELECT COUNT(*) FROM events WHERE type = 'portfolio.synced'"
    ).fetchone()[0]
    job_runs = db.connection.execute(
        "SELECT COUNT(*) FROM events WHERE type = 'job.ran' AND subject = 'job:portfolio_sync'"
    ).fetchone()[0]
    assert (snapshots, synced, job_runs) == (1, 1, 0)


def test_runtime_from_settings_wires_trade_update_to_immediate_sync(tmp_path, monkeypatch):
    """A broker trade update captured by Runtime.from_settings triggers sync_portfolio
    immediately, without waiting for the next 15s/60s job tick."""
    import bootstrap
    import brokers.alpaca as alpaca
    import runtime.broker_stream as broker_stream
    import runtime.core as core

    db = OfficeDB(tmp_path / "sync_wiring.db")
    now = datetime(2026, 6, 1, 14, 30, 0, tzinfo=UTC)
    event_log = EventLog(db=db, bus=EventBus())
    office = build_test_office(db=db, clock=lambda: now, event_log=event_log)

    monkeypatch.setattr(bootstrap, "build_office", lambda **kwargs: office)
    monkeypatch.setattr(
        alpaca,
        "get_alpaca_credentials",
        lambda env=None: {
            "configured": True,
            "trading_url": "https://paper.example",
            "api_key": "key",
            "secret_key": "secret",
        },
    )

    captured: dict = {}

    class FakeStream:
        def __init__(self, **kwargs):
            captured.update(kwargs)

        def start(self):
            pass

        def stop(self):
            pass

    monkeypatch.setattr(broker_stream, "AlpacaTradeUpdateStream", FakeStream)

    core.Runtime.from_settings(env={})
    on_trade_update = captured.get("on_trade_update")
    assert on_trade_update is not None

    on_trade_update({"event": "fill", "order_id": "42", "side": "buy", "symbol": "AAPL"})

    events = db.connection.execute(
        "SELECT actor FROM events WHERE type = 'portfolio.synced' "
        "ORDER BY id DESC LIMIT 1"
    ).fetchall()
    assert events and events[0]["actor"] == "system:broker_trade_update"
