"""Opt-in read-only check of the real keyless vendors: one small request each, nothing written to an account.

    uv run pytest -m integration tests/integration/test_data_vendors.py -q
"""

from datetime import UTC, datetime, timedelta

import pytest

from data.cache import DataCache
from data.market_data_setup import CacheMarketDataAdapter, build_data_cache
from storage.office_db import OfficeDB

pytestmark = pytest.mark.integration


@pytest.fixture(scope="module")
def cache(tmp_path_factory) -> DataCache:
    db = OfficeDB(tmp_path_factory.mktemp("vendors") / "check.db")  # never the account database
    yield build_data_cache(db, env={})  # no keys: only the keyless vendors
    db.close()


@pytest.mark.parametrize(
    "kind", ["fundamentals", "ratios", "ratings", "insider", "securities"]
)
def test_ticker_data(cache: DataCache, kind: str) -> None:
    rows = cache.get(kind, "AAPL")
    assert rows and not rows.stale and rows.source.startswith("openbb:")


def test_statements_of_a_company_and_of_an_etf(cache: DataCache) -> None:
    company = cache.get("fundamentals", "AAPL")[0]["data"]
    for period in ("annual", "quarterly"):
        for name, line in (
            ("income_statement", "net_income"), ("balance_sheet", "total_assets"),
            ("cash_flow", "net_cash_from_operating_activities"),
        ):
            assert company[period][name][line][0], f"{period} {name}"
    assert "not_applicable" in cache.get("fundamentals", "SPY")[0]["data"]


def test_a_foreign_company_has_statements_or_says_what_to_change(cache: DataCache) -> None:
    answer = CacheMarketDataAdapter(cache).financials("TSM")
    print(answer)
    assert "annual" in answer or "data.vendor.fundamentals" in answer["missing"]


@pytest.mark.parametrize("kind", ["econ_calendar", "macro_series", "sector_performance"])
def test_market_data(cache: DataCache, kind: str) -> None:
    rows = cache.get(kind)
    assert rows and not rows.stale


@pytest.mark.parametrize("interval", ["1d", "1h"])
def test_prices_are_recent_and_a_second_refresh_adds_no_duplicates(cache: DataCache, interval: str) -> None:
    first = cache.get("prices_ohlcv", "AAPL", interval=interval)
    second = cache.get("prices_ohlcv", "AAPL", interval=interval, force=True)
    days = [row["ts"] for row in second]
    assert len(days) == len(set(days)) and len(second) >= len(first) > 100
    newest = datetime.fromisoformat(days[-1].replace("Z", "+00:00"))
    assert datetime.now(UTC) - newest < timedelta(days=6)
