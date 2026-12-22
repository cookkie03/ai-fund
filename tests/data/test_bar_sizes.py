"""Every bar size offered in the settings is known to the price cache: how much history, when to refresh."""

from datetime import UTC, datetime, timedelta

import pytest

from config.defaults import BAR_TIMEFRAMES
from data.cache import DataCache
from data.price_window import HISTORY_DAYS
from storage.office_db import OfficeDB

NOON = datetime(2026, 12, 9, 17, 0, tzinfo=UTC)  # Wednesday 12:00 New York


def test_history_covers_every_bar_size_and_the_fourteen_bar_indicators():
    assert HISTORY_DAYS.keys() == BAR_TIMEFRAMES.keys()
    for size in ("1d", "1w"):
        assert timedelta(days=HISTORY_DAYS[size]) >= 100 * BAR_TIMEFRAMES[size]


@pytest.mark.parametrize("interval, still_fresh, expired", [
    ("30m", timedelta(minutes=29), timedelta(minutes=30)),
    ("1h", timedelta(minutes=59), timedelta(hours=1)),
    ("1w", timedelta(hours=3), timedelta(hours=5)),  # the open week changes at every daily close (16:00)
])
def test_bars_are_fetched_again_only_when_they_can_have_changed(tmp_path, interval, still_fresh, expired):
    clock, requests = [NOON], []

    def vendor(symbol, start, end, interval):
        requests.append(interval)
        return [{"ts": NOON, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1, "source": "fake"}]

    cache = DataCache(OfficeDB(tmp_path / "o.db"), providers={"prices_ohlcv": vendor}, clock=lambda: clock[0])
    cache.get("prices_ohlcv", "AAPL", interval=interval)
    clock[0] = NOON + still_fresh
    cache.get("prices_ohlcv", "AAPL", interval=interval)
    assert len(requests) == 1
    clock[0] = NOON + expired
    cache.get("prices_ohlcv", "AAPL", interval=interval)
    assert requests == [interval, interval]
