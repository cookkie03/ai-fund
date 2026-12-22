"""Schema validation for agent input models (OHLCV interval canonicalization)."""

import pytest
from pydantic import ValidationError

from config.defaults import BAR_TIMEFRAMES
from tools.schemas import OHLCVInput


def test_ohlcv_interval_accepts_canonical_values():
    for interval in BAR_TIMEFRAMES:
        assert OHLCVInput(ticker="AAPL", interval=interval).interval == interval


def test_ohlcv_interval_defaults_to_none():
    assert OHLCVInput(ticker="AAPL").interval is None


def test_ohlcv_interval_rejects_non_canonical_value():
    with pytest.raises(ValidationError, match="1wk"):
        OHLCVInput(ticker="AAPL", interval="1wk")
