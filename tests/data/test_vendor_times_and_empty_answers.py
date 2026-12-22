"""Yahoo intraday times, empty vendor answers and macro event names, up to what is stored."""

from datetime import UTC, datetime, timedelta

import pandas as pd
import pytest

from data.cache import DataCache
from data.market_data_setup import CacheMarketDataAdapter
from data.openbb_gateway import OpenBBGateway, OpenBBGatewayError
from data.providers.openbb import OpenBBProvider
from storage.migrations import MIGRATIONS
from storage.office_db import OfficeDB

NOW = datetime(2026, 12, 7, 16, 0, tzinfo=UTC)


def _yahoo_answer(tickers, interval, ignore_tz, **kwargs):
    """What yfinance.download returns: New York times, without the zone when ``ignore_tz`` is set."""
    hour = "00:00" if interval == "1d" else "09:30"
    summer_and_winter = [f"2026-06-01 {hour}", f"2026-12-07 {hour}"]
    index = pd.DatetimeIndex(summer_and_winter, name="Datetime", tz="America/New_York")
    if ignore_tz:
        index = index.tz_localize(None)
    fields = {"Open": 1.0, "High": 2.0, "Low": 0.5, "Close": 1.5, "Adj Close": 1.5, "Volume": 10}
    return pd.concat({tickers: pd.DataFrame(fields, index=index)}, axis=1)


def test_yahoo_hourly_bars_are_stored_in_utc(monkeypatch) -> None:
    """Goes through the real OpenBB: it fails if an upgrade changes how times come back."""
    from openbb import obb

    monkeypatch.setattr("yfinance.download", _yahoo_answer)
    provider = OpenBBProvider(client=obb, provider="yfinance", credentials={})
    bars = provider.get_ohlcv_history("AAPL", datetime(2026, 5, 1, tzinfo=UTC), NOW, interval="1h")
    assert [bar.timestamp.isoformat() for bar in bars] == [
        "2026-06-01T13:30:00+00:00", "2026-12-07T14:30:00+00:00",
    ]


def test_daily_bars_keep_their_date(monkeypatch) -> None:
    from openbb import obb

    monkeypatch.setattr("yfinance.download", _yahoo_answer)
    provider = OpenBBProvider(client=obb, provider="yfinance", credentials={})
    bars = provider.get_ohlcv_history("AAPL", datetime(2026, 5, 1, tzinfo=UTC), NOW, interval="1d")
    assert [bar.timestamp.date().isoformat() for bar in bars] == ["2026-06-01", "2026-12-07"]


def test_vendor_without_data_is_an_empty_answer_not_a_failure(monkeypatch) -> None:
    from openbb import obb

    monkeypatch.setattr("yfinance.download", lambda **kwargs: pd.DataFrame())
    gateway = OpenBBGateway(obb)
    assert gateway.run("equity.price.historical", "yfinance", symbol="NEWCO") == []


@pytest.fixture
def db(tmp_path):
    with OfficeDB(tmp_path / "office.db") as office_db:
        yield office_db


FULL = {
    "ratios": {"source": "v", "data": {"pe": 30.0}},
    "ratings": {"source": "v", "data": {"rating": "buy"}},
    "fundamentals": {"source": "v", "data": {"market_cap": 1}},
    "insider": [{"transaction_date": "2026-12-01", "owner_name": "X", "source": "v"}],
    "securities": {"symbol": "AAPL", "name": "Apple", "sector": "Technology", "source": "v"},
    "macro_series": [{"series_id": "CPI", "ts": "2026-11-01", "value": 3.0, "source": "v"}],
    "econ_calendar": [{"kind": "macro", "ts": "2026-12-09T13:30:00+00:00", "title": "CPI", "source": "v"}],
    "sector_performance": [{"sector": "Energy", "ts": "2026-12-07", "perf": {"1d": 1.0}, "source": "v"}],
}
MARKET_KINDS = ("macro_series", "econ_calendar", "sector_performance")


@pytest.mark.parametrize("kind", FULL)
def test_empty_answer_over_expired_data_is_marked_old(db, kind) -> None:
    clock = [NOW]
    answers = [FULL[kind], {} if isinstance(FULL[kind], dict) else []]
    cache = DataCache(db, {kind: lambda *args: answers.pop(0)}, clock=lambda: clock[0])
    key = None if kind in MARKET_KINDS else "AAPL"
    assert not cache.get(kind, key).stale
    clock[0] += timedelta(days=60)
    old = cache.get(kind, key)
    assert len(old) == 1 and old.stale
    assert "no " + kind in str(old.error)


@pytest.mark.parametrize("kind", FULL)
def test_empty_answer_with_nothing_stored_is_just_no_data(db, kind) -> None:
    empty = {"source": "v", "data": {}} if isinstance(FULL[kind], dict) else []
    cache = DataCache(db, {kind: lambda *args: empty}, clock=lambda: NOW)
    assert cache.get(kind, None if kind in MARKET_KINDS else "AAPL") == []


def test_macro_series_with_every_vendor_down_is_an_error() -> None:
    class DownGateway:
        def run(self, route, provider, **params):
            raise OpenBBGatewayError("down")

    provider = OpenBBProvider(client=object(), clock=lambda: NOW, credentials={})
    provider._gateway = DownGateway()
    for call in (lambda: provider.get_macro_series("CPI"), provider.get_macro_series, provider.get_sector_performance):
        with pytest.raises(RuntimeError, match="unavailable"):
            call()


def test_macro_events_keep_their_name_and_country_and_agents_see_the_next_ones(db) -> None:
    def event(title, country, ts):
        return {"kind": "macro", "ts": ts, "title": title, "country": country, "importance": None, "source": "v"}

    events = [
        event("GDP", "Japan", "2026-12-01T00:00:00+00:00"),
        event("GDP", "United States", "2026-12-09T13:30:00+00:00"),
        event("GDP", "Canada", "2026-12-09T13:30:00+00:00"),
    ]
    cache = DataCache(db, {"econ_calendar": lambda: events}, clock=lambda: NOW)
    assert len(cache.get("econ_calendar")) == 3
    upcoming = CacheMarketDataAdapter(cache).econ_calendar()
    assert [(e["event_name"], e["data"]["country"], e["impact"]) for e in upcoming] == [
        ("GDP", "United States", None), ("GDP", "Canada", None),
    ]


def test_migration_drops_only_the_bars_with_wrong_times(db) -> None:
    rows = [("1h", "openbb:yfinance"), ("1m", "openbb:yfinance"), ("1d", "openbb:yfinance"), ("1m", "downsampled"), ("1h", "openbb:fmp")]
    for interval, source in rows:
        db.connection.execute(
            "INSERT INTO prices_ohlcv (symbol, ts, interval, o, h, l, c, v, source, fetched_at) "
            "VALUES (?, 't', ?, 1, 1, 1, 1, 1, ?, 't')", (source, interval, source),
        )
    sql = next(sql for version, _, sql in MIGRATIONS if version == 16)
    for statement in filter(str.strip, sql.split(";")):
        db.connection.execute(statement)
    left = {tuple(r) for r in db.connection.execute("SELECT interval, source FROM prices_ohlcv")}
    assert left == {("1d", "openbb:yfinance"), ("1m", "downsampled"), ("1h", "openbb:fmp")}
