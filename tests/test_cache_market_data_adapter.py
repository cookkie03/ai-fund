"""CacheMarketDataAdapter: latest bars in chronological order, no invented prices."""

from types import SimpleNamespace

import pytest

from data.cache import DataCache
from data.market_data_setup import CacheMarketDataAdapter
from storage.office_db import OfficeDB
from tools.agent_tools.fundamental_analyst import add_fundamental_analyst_tools


class _Bars(list):
    pass


class _Cache:
    def __init__(self, rows):
        self.rows = rows

    def get(self, kind, key=None, **kwargs):
        return _Bars(self.rows)


def _bar(i):
    return {"ts": f"2026-01-{i:02d}T00:00:00Z", "o": i, "h": i + 1, "l": i - 1, "c": i, "v": 10}


def test_ohlcv_returns_latest_bars_in_ascending_order():
    adapter = CacheMarketDataAdapter(_Cache([_bar(i) for i in range(1, 11)]))
    bars = adapter.ohlcv("AAPL", "1d", 3)
    assert [b["c"] for b in bars] == [8, 9, 10]


def test_quote_uses_latest_bar():
    adapter = CacheMarketDataAdapter(_Cache([_bar(i) for i in range(1, 6)]))
    assert adapter.quote("aapl")["price"] == 5.0


def test_quote_without_data_raises_instead_of_inventing_a_price():
    adapter = CacheMarketDataAdapter(_Cache([]))
    with pytest.raises(RuntimeError):
        adapter.quote("AAPL")


def test_news_limit_is_applied():
    rows = [{"headline": str(i)} for i in range(16)]
    adapter = CacheMarketDataAdapter(_Cache(rows))
    assert len(adapter.news("AAPL", limit=3)) == 3


def _ratios_tool_answer(tmp_path, providers):
    """What the Fundamental Analyst reads from ``ratios``, through the real cache and database."""
    cache = DataCache(db=OfficeDB(tmp_path / "office.db"), providers=providers)
    env = SimpleNamespace(market_data=CacheMarketDataAdapter(cache))
    handlers = {}
    add_fundamental_analyst_tools(
        env, [], lambda *, name, handler, **_: handlers.update({name: handler}),
        role="fundamental_analyst", agent_name="fundamental_analyst", chat_id=1, cycle_id=None,
    )
    return handlers["ratios"]("aapl")


def test_ratios_tool_reads_the_ratios_table_not_the_fundamentals_one(tmp_path):
    answer = _ratios_tool_answer(tmp_path, {
        "fundamentals": lambda symbol: {"source": "v", "data": {"market_cap": 1}},
        "ratios": lambda symbol: {"source": "v", "data": {"pe_ratio": 38.5}},
    })
    assert answer["data"] == {"pe_ratio": 38.5}
    assert answer["source"] == "v" and answer["fetched_at"] and answer["stale"] is False


def test_ratios_tool_reports_a_vendor_that_is_down(tmp_path):
    def down(symbol):
        raise RuntimeError("vendor down")

    with pytest.raises(RuntimeError, match="vendor down"):
        _ratios_tool_answer(tmp_path, {"ratios": down})


def test_ratios_tool_says_when_a_ticker_has_no_ratios(tmp_path):
    answer = _ratios_tool_answer(tmp_path, {"ratios": lambda symbol: {"source": "v", "data": {}}})
    assert answer == {"symbol": "AAPL", "missing": "no ratios available for this ticker"}
