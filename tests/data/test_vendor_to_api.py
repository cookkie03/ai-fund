"""Market data path: vendor -> cache -> database -> read API, with repeated, empty and failed answers."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from bootstrap import build_test_office
from data.cache import DataCache
from data.market_data_setup import CacheMarketDataAdapter
from runtime.core import Runtime
from storage.office_db import OfficeDB


class FakeVendor:
    """Daily bars whose answer the test changes: a list of closes, or an error."""

    def __init__(self) -> None:
        self.closes = [100.0, 101.0]
        self.error: Exception | None = None

    def __call__(self, symbol: str, interval: str, start: datetime, end: datetime) -> list[dict]:
        if self.error is not None:
            raise self.error
        return [
            {"symbol": symbol, "interval": interval, "ts": f"2026-06-0{day}T00:00:00Z", "source": "fake",
             "o": close, "h": close + 1, "l": close - 1, "c": close, "v": 10.0}
            for day, close in enumerate(self.closes, start=1)
        ]


@pytest.fixture
def market(tmp_path):
    """(db, cache, vendor, clock) with an empty database."""
    db = OfficeDB(tmp_path / "market.db")
    vendor = FakeVendor()
    clock = [datetime(2026, 6, 2, 15, 0, tzinfo=UTC)]
    yield db, DataCache(db, {"prices_ohlcv": vendor}, clock=lambda: clock[0]), vendor, clock
    db.close()


def _stored(db: OfficeDB) -> list[tuple]:
    return [tuple(r) for r in db.connection.execute("SELECT ts, c, source, stale FROM prices_ohlcv ORDER BY ts")]


def test_repeated_ingest_updates_bars_without_duplicates(market):
    db, cache, vendor, _ = market
    cache.get("prices_ohlcv", "AAPL", interval="1d")
    cache.get("prices_ohlcv", "AAPL", interval="1d", force=True)
    vendor.closes = [100.0, 105.0, 106.0]  # last bar corrected, one more bar
    cache.get("prices_ohlcv", "AAPL", interval="1d", force=True)

    assert _stored(db) == [
        ("2026-06-01T00:00:00Z", 100.0, "fake", 0),
        ("2026-06-02T00:00:00Z", 105.0, "fake", 0),
        ("2026-06-03T00:00:00Z", 106.0, "fake", 0),
    ]


def test_an_empty_answer_stores_nothing_and_a_failed_one_is_an_error(market):
    db, cache, vendor, _ = market
    vendor.closes = []
    assert list(cache.get("prices_ohlcv", "NEWCO", interval="1d")) == []
    vendor.error = ConnectionError("vendor down")
    with pytest.raises(ConnectionError):
        cache.get("prices_ohlcv", "NEWCO", interval="1d")
    assert _stored(db) == []


def test_bars_reach_the_read_api_and_survive_a_restart(tmp_path, market, auth_client):
    db, cache, vendor, clock = market
    office = build_test_office(db=db, market_data=CacheMarketDataAdapter(cache))
    client = auth_client(Runtime(office=office))
    first = client.get("/v1/read/bars", params={"ticker": "AAPL", "timeframe": "1d"}).json()
    assert [bar["close"] for bar in first] == [100.0, 101.0]
    assert first[0]["time"] == int(datetime(2026, 6, 1, tzinfo=UTC).timestamp())

    # Restart with the vendor down and the bars expired: the API answers with what is stored, marked stale.
    vendor.error = ConnectionError("vendor down")
    clock[0] += timedelta(days=3)
    with OfficeDB(db.path) as reopened:
        cache = DataCache(reopened, {"prices_ohlcv": vendor}, clock=lambda: clock[0])
        office = build_test_office(db=reopened, market_data=CacheMarketDataAdapter(cache))
        again = auth_client(Runtime(office=office)).get("/v1/read/bars", params={"ticker": "AAPL", "timeframe": "1d"})
        assert again.json() == first
        assert {row[3] for row in _stored(reopened)} == {1}
