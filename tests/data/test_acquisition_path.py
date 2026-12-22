"""Issue #27: vendor -> database -> read model with a fake vendor, across restarts, errors and crashes."""

from datetime import UTC, datetime, timedelta

import pytest

from bootstrap import build_test_office
from data.cache import DataCache
from data.market_data_setup import CacheMarketDataAdapter
from runtime.core import Runtime
from runtime.jobs import DataRefreshJob
from storage.office_db import OfficeDB

MONDAY = datetime(2026, 12, 7, 16, 0, tzinfo=UTC)  # 11:00 New York


class FakeVendor:
    """Daily bars up to the requested end; can fail or restate prices like after a split."""

    def __init__(self) -> None:
        self.requests: list[tuple[datetime, datetime]] = []
        self.error: Exception | None = None
        self.scale = 1.0

    def bars(self, symbol, start, end, interval="1d"):
        self.requests.append((start, end))
        if self.error:
            raise self.error
        day = start.replace(hour=0, minute=0)
        out = []
        while day <= end:
            price = (100 + day.toordinal() % 7) * self.scale
            out.append({
                "ts": day, "open": price, "high": price + 1, "low": price - 1,
                "close": price, "volume": 10, "source": "fake",
            })
            day += timedelta(days=1)
        return out


class World:
    """One account: its DB file survives a restart, everything else is rebuilt."""

    def __init__(self, path) -> None:
        self.path = path
        self.vendor = FakeVendor()
        self.now = MONDAY
        self.start()

    def start(self) -> None:
        self.db = OfficeDB(self.path)
        self.cache = DataCache(
            self.db, providers={"prices_ohlcv": self.vendor.bars}, clock=lambda: self.now
        )
        office = build_test_office(db=self.db)
        office.data_cache = self.cache
        self.runtime = Runtime(office=office)
        self.job = DataRefreshJob(self.runtime)
        self.job._adaptive().clock = lambda: self.now

    def restart(self) -> None:
        self.db.close()
        self.start()

    def run_job(self) -> None:
        self.job.run(self.now)

    def bars(self) -> list[tuple[str, float]]:
        rows = self.db.connection.execute("SELECT ts, c FROM prices_ohlcv ORDER BY ts").fetchall()
        return [(r["ts"], r["c"]) for r in rows]

    def status(self) -> dict:
        return next(e for e in self.runtime.read.extractors() if e["kind"] == "prices_ohlcv")


@pytest.fixture
def world(tmp_path):
    world = World(tmp_path / "office.db")
    world.db.add_watchlist("AAPL", note="test")
    yield world
    world.db.close()


def test_first_fill_then_restart_reads_the_db_without_calling_the_vendor(world) -> None:
    world.run_job()
    assert world.vendor.requests == [(MONDAY - timedelta(days=730), MONDAY)]
    stored = world.bars()

    world.restart()
    quote = CacheMarketDataAdapter(world.cache).quote("AAPL")

    assert len(world.vendor.requests) == 1
    assert len(stored) == 731 and world.bars() == stored
    assert quote["price"] == stored[-1][1]
    assert world.status()["last_fetch"] == "2026-12-07T16:00:00Z"


def test_refresh_asks_only_for_the_missing_days_and_never_duplicates(world) -> None:
    world.run_job()
    world.now += timedelta(days=3)
    world.run_job()

    start, end = world.vendor.requests[-1]
    assert end - start < timedelta(days=9)  # three new days plus the overlap
    days = [ts for ts, _ in world.bars()]
    assert len(days) == len(set(days)) == 734


def test_history_saved_by_an_older_version_is_filled_backwards(world) -> None:
    recent = world.vendor.bars("AAPL", MONDAY - timedelta(days=30), MONDAY)
    world.cache.providers["prices_ohlcv"] = lambda *args, **kwargs: recent
    world.run_job()
    world.cache.providers["prices_ohlcv"] = world.vendor.bars

    world.now += timedelta(days=1)
    world.run_job()

    assert len(world.bars()) == 731


def test_split_replaces_the_whole_history(world) -> None:
    world.run_job()
    world.vendor.scale = 0.5
    world.now += timedelta(days=1)
    world.run_job()

    assert max(close for _, close in world.bars()) <= 53


def test_vendor_error_serves_marked_old_data_then_recovers(world) -> None:
    world.run_job()
    stored = world.bars()
    world.vendor.error = RuntimeError("HTTP 429 too many requests")
    world.now += timedelta(days=1)
    world.run_job()

    old = world.db.connection.execute("SELECT MIN(stale) FROM prices_ohlcv").fetchone()[0]
    status = world.status()
    assert old == 1 and world.bars() == stored
    assert "429" in status["last_error"]
    # A rate limit pauses the vendor even though old rows could be served.
    assert world.job._adaptive().backoff.paused_until("prices_ohlcv", world.now) is not None

    world.restart()
    world.vendor.error = None
    world.now += timedelta(hours=5)
    world.run_job()
    assert world.db.connection.execute("SELECT MAX(stale) FROM prices_ohlcv").fetchone()[0] == 0
    assert world.status()["last_error"] is None
    assert len(world.bars()) == 732


def test_error_on_first_fill_is_reported_and_retried(world) -> None:
    world.vendor.error = RuntimeError("connection reset")
    world.run_job()
    assert world.bars() == []
    assert "connection reset" in world.status()["last_error"]
    assert world.status()["missing"] == ["AAPL"]

    world.vendor.error = None
    world.now += timedelta(hours=5)
    world.run_job()
    assert len(world.bars()) == 731


def test_crash_while_storing_leaves_nothing_half_written(world, monkeypatch) -> None:
    class Killed(BaseException):
        """The process dies: no `except Exception` runs."""

    real_store = world.cache._store_prices

    def die_halfway(rows):
        real_store(rows[:100])
        raise Killed

    monkeypatch.setattr(world.cache, "_store_prices", die_halfway)
    with pytest.raises(Killed):
        world.run_job()

    world.restart()
    assert world.bars() == []
    world.now += timedelta(hours=1)
    assert world.job.next_run(world.now) == world.now
    world.run_job()
    assert len(world.bars()) == 731


def test_hourly_bars_expire_after_one_bar(world) -> None:
    """The price alerts read hourly bars every hour: they must not see the ones of this morning."""
    world.cache.get("prices_ohlcv", "AAPL", interval="1h")
    world.now += timedelta(minutes=59)
    world.cache.get("prices_ohlcv", "AAPL", interval="1h")
    assert len(world.vendor.requests) == 1
    world.now += timedelta(minutes=1)
    world.cache.get("prices_ohlcv", "AAPL", interval="1h")
    assert len(world.vendor.requests) == 2


def test_same_insider_trades_are_stored_once_and_same_day_trades_are_kept(world) -> None:
    trades = [
        {"transaction_date": MONDAY, "owner_name": "X", "shares": 10, "source": "sec"},
        {"transaction_date": MONDAY, "owner_name": "X", "shares": 20, "source": "sec"},
    ]
    world.cache.providers["insider"] = lambda symbol: trades
    world.cache.get("insider", "AAPL")
    world.now += timedelta(days=2)
    assert len(world.cache.get("insider", "AAPL")) == 2


def test_empty_answer_does_not_hide_the_last_good_ratios(world) -> None:
    answers = [{"source": "v", "data": {"pe_ratio": 30.0}}, {"source": "v", "data": {}}]
    world.cache.providers["ratios"] = lambda symbol: answers.pop(0)
    world.cache.get("ratios", "AAPL")
    second = world.cache.get("ratios", "AAPL", force=True)
    assert second.stale and second[0]["data"] == {"pe_ratio": 30.0}


def test_earnings_keep_the_vendor_date_and_reach_the_calendar(world) -> None:
    item = {
        "kind": "earnings", "ts": "2026-12-17T00:00:00+00:00", "title": "Earnings: AAPL",
        "ticker": "AAPL", "importance": "high", "source": "openbb:nasdaq",
    }
    world.cache.providers["earnings"] = lambda symbol: [item]
    world.cache.get("earnings", "AAPL")
    world.now += timedelta(days=2)
    rows = world.cache.get("earnings", "AAPL")
    assert [r["date"] for r in rows] == ["2026-12-17"]
    assert [e["title"] for e in world.db.query_calendar("earnings", tickers=["AAPL"])] == ["Earnings: AAPL"]


def _report_on(day: str) -> dict:
    return {"kind": "earnings", "ts": f"{day}T00:00:00+00:00", "title": "Earnings: AAPL", "ticker": "AAPL",
            "source": "openbb:nasdaq"}


def test_a_moved_earnings_date_replaces_the_old_one(world) -> None:
    def fetch(*days: str) -> list[str]:
        world.cache.providers["earnings"] = lambda symbol: [_report_on(day) for day in days]
        rows = world.cache.get("earnings", "AAPL", force=True)
        calendar = world.db.query_calendar("earnings", tickers=["AAPL"])
        assert sorted(e["ts"][:10] for e in calendar) == sorted(r["date"] for r in rows)
        return [r["date"] for r in rows]

    fetch("2026-09-10")  # the last report, already published
    assert fetch("2026-12-17") == ["2026-12-17", "2026-09-10"]
    assert fetch("2026-12-15") == ["2026-12-15", "2026-09-10"]
    # An answer that names no date (moved past the vendor's window, or a gap) erases nothing.
    assert fetch() == ["2026-12-15", "2026-09-10"]
