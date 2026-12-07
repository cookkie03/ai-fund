"""Adaptive extractors: intervals by urgency and market hours, vendor backoff, earliest due."""

import json
from datetime import UTC, datetime, timedelta

from data.adaptive import (
    AdaptiveScheduler,
    VendorBackoff,
    interval_for,
    is_market_open,
    is_rate_limited,
    urgency_factor,
)
from storage.office_db import OfficeDB

OPEN = datetime(2026, 12, 7, 16, 0, tzinfo=UTC)  # Monday 11:00 New York
CLOSED = datetime(2026, 12, 6, 16, 0, tzinfo=UTC)  # Sunday


def test_market_hours() -> None:
    assert is_market_open(OPEN)
    assert not is_market_open(CLOSED)
    assert not is_market_open(datetime(2026, 12, 7, 22, 0, tzinfo=UTC))  # 17:00 NY


def test_urgency_held_near_far_and_between() -> None:
    assert urgency_factor(None, held=True) == 1.0
    assert urgency_factor(0.5, held=False) == 1.0
    assert urgency_factor(5.0, held=False) == 4.0
    assert urgency_factor(None, held=False) == 4.0
    assert urgency_factor(2.0, held=False) == 2.5


def test_interval_by_kind_and_market() -> None:
    base = timedelta(hours=1)
    assert interval_for("prices_ohlcv", now=OPEN, held=True, base=base) == base
    assert interval_for("prices_ohlcv", now=OPEN, distance_atr=10, base=base) == 4 * base
    assert interval_for("prices_ohlcv", now=CLOSED, held=True, base=base) == 4 * base
    # Slow kinds ignore urgency.
    assert interval_for("fundamentals", now=OPEN, held=True) == timedelta(days=1)
    assert interval_for("macro_series", now=CLOSED) == timedelta(hours=6)


def test_rate_limit_detection() -> None:
    assert is_rate_limited("HTTP 429 Too Many Requests")
    assert is_rate_limited(RuntimeError("Rate limit exceeded"))
    assert not is_rate_limited("connection reset")


def test_backoff_doubles_and_survives_restart(tmp_path) -> None:
    db = OfficeDB(tmp_path / "x.db")
    try:
        backoff = VendorBackoff(db.connection)
        first = backoff.record_failure("ratings", "429", OPEN)
        assert first == OPEN + timedelta(minutes=1)
        second = backoff.record_failure("ratings", "429", OPEN)
        assert second == OPEN + timedelta(minutes=2)
        # A new instance (restart) still sees the pause.
        assert VendorBackoff(db.connection).paused_until("ratings", OPEN) == second
        assert VendorBackoff(db.connection).paused_until("news", OPEN) is None
        for _ in range(10):
            last = backoff.record_failure("ratings", "429", OPEN)
        assert last == OPEN + timedelta(hours=1)
        backoff.record_success("ratings", OPEN)
        assert backoff.paused_until("ratings", OPEN) is None
    finally:
        db.close()


def _bars(db: OfficeDB, symbol: str, close: float, atr: float, n: int = 15) -> None:
    for i in range(n):
        ts = (OPEN - timedelta(hours=n - i)).isoformat()
        db.connection.execute(
            "INSERT INTO prices_ohlcv (symbol, ts, interval, o, h, l, c, v, source, fetched_at) "
            "VALUES (?, ?, '1h', ?, ?, ?, ?, 0, 't', ?)",
            (symbol, ts, close, close + atr / 2, close - atr / 2, close, OPEN.isoformat()),
        )
    db.connection.commit()


def test_scheduler_near_level_refreshes_faster_than_far(tmp_path) -> None:
    db = OfficeDB(tmp_path / "x.db")
    try:
        _bars(db, "NEAR", close=100.0, atr=2.0)
        _bars(db, "FAR", close=100.0, atr=2.0)
        for ticker, entry in (("NEAR", 99.0), ("FAR", 80.0)):
            db.connection.execute(
                "INSERT INTO ticker_state (ticker, state_json, updated_ts) VALUES (?, ?, ?)",
                (ticker, json.dumps({"draft": {"entry": entry}}), OPEN.isoformat()),
            )
        db.connection.commit()
        sched = AdaptiveScheduler(db.connection, clock=lambda: OPEN, bar_interval=timedelta(hours=1))
        assert sched.next_due("prices_ohlcv", "NEAR") == OPEN + timedelta(hours=1)
        assert sched.next_due("prices_ohlcv", "FAR") == OPEN + timedelta(hours=4)
        assert not sched.is_due("prices_ohlcv", "NEAR")
        # Never fetched: due now; earliest due is the minimum.
        assert sched.is_due("ratings", "NEAR")
        assert sched.earliest_due(["NEAR", "FAR"], ["prices_ohlcv"], [], OPEN) == OPEN + timedelta(hours=1)
    finally:
        db.close()


def test_failed_attempt_waits_and_paused_vendor_is_not_due(tmp_path) -> None:
    db = OfficeDB(tmp_path / "x.db")
    try:
        sched = AdaptiveScheduler(db.connection, clock=lambda: OPEN)
        sched.mark_attempt("insider", "AAPL")
        assert sched.next_due("insider", "AAPL") == OPEN + timedelta(hours=12)
        sched.record_result("macro_series", RuntimeError("429"))
        assert sched.next_due("macro_series", None) == OPEN + timedelta(minutes=1)
        assert not sched.is_due("macro_series", None)
    finally:
        db.close()


def test_refresh_fetches_only_due_items_and_pauses_on_rate_limit(tmp_path) -> None:
    from data.refresh import refresh_watchlist_and_portfolio

    db = OfficeDB(tmp_path / "x.db")
    try:
        calls: list[tuple[str, str | None]] = []

        class _Cache:
            providers = {"ratings": object(), "macro_series": object()}

            def __init__(self):
                self.db = db

            def get(self, kind, key=None, force=False):
                calls.append((kind, key))
                if kind == "macro_series":
                    raise RuntimeError("HTTP 429 rate limit")
                return type("C", (), {"stale": False})()

        sched = AdaptiveScheduler(db.connection, clock=lambda: OPEN)
        out = refresh_watchlist_and_portfolio(_Cache(), tickers=["AAPL"], scheduler=sched)
        assert ("ratings", "AAPL") in calls and ("macro_series", None) in calls
        assert sched.backoff.paused_until("macro_series", OPEN) is not None
        assert out["errors"]

        calls.clear()
        out = refresh_watchlist_and_portfolio(_Cache(), tickers=["AAPL"], scheduler=sched)
        assert calls == []  # ratings attempted a moment ago, macro paused
        assert out["not_due"] == 2
    finally:
        db.close()


def test_data_refresh_job_sleeps_until_earliest_due(monkeypatch) -> None:
    from runtime import jobs

    last = OPEN
    monkeypatch.setattr(jobs, "_get_last_run", lambda runtime, name: last)
    job = jobs.DataRefreshJob(runtime=object())
    monkeypatch.setattr(job, "_compute_next", lambda now: None)

    job._next = last + timedelta(minutes=7)
    assert job.next_run(last) == last + timedelta(minutes=7)
    job._next = last + timedelta(seconds=5)  # never a busy loop
    assert job.next_run(last) == last + timedelta(minutes=1)
    job._next = last + timedelta(hours=5)  # watchlist re-checked at least hourly
    assert job.next_run(last) == last + timedelta(hours=1)


def test_attempts_survive_restart_and_are_seen_by_readers(tmp_path) -> None:
    db = OfficeDB(tmp_path / "x.db")
    try:
        job = AdaptiveScheduler(db.connection, clock=lambda: OPEN)
        job.mark_attempt("insider", "BRK.B")
        job.flush()
        # A fresh instance (status endpoint, or the job after a restart) knows the retry time.
        reader = AdaptiveScheduler(db.connection, clock=lambda: OPEN)
        assert reader.next_due("insider", "BRK.B") == OPEN + timedelta(hours=12)
        assert reader.is_due("insider", "AAPL")
    finally:
        db.close()
