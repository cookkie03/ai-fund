"""How much price history the first download asks for, per bar size."""

from datetime import timedelta

import pytest

from data.refresh import adapt_market_data_provider


@pytest.mark.parametrize("interval, days", [("5m", 30), ("1h", 30), ("1d", 100), ("1w", 700)])
def test_first_download_covers_enough_bars_for_the_indicators(interval, days):
    asked = {}

    class Provider:
        def get_ohlcv_history(self, symbol, start, end, interval):
            asked["window"] = end - start

    adapt_market_data_provider(Provider())("AAPL", interval=interval)
    assert asked["window"] == timedelta(days=days)
