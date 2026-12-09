"""Test for OpenBBProvider: gateway-based, vendor per data type, no OpenBB type exposed."""

from datetime import UTC, date, datetime
from decimal import Decimal

import pytest

from data.interface import MarketDataProvider
from data.models import FundamentalObservation, PriceBar
from data.openbb_gateway import OpenBBGatewayError
from data.providers.openbb import OpenBBProvider
from data.openbb_gateway import OpenBBGatewayError


class _FakeResponse:
    """Minimal OpenBB response: to_df() returns a list of records."""

    def __init__(self, records):
        self._records = records

    def to_df(self):
        return list(self._records)


class _FakeEquityPrice:
    def __init__(self):
        self.calls = []

    def historical(self, *, symbol, start_date, end_date, provider, interval):
        self.calls.append((symbol, start_date, end_date, provider, interval))
        return _FakeResponse(
            [
                {
                    "date": datetime(2024, 1, 2, tzinfo=UTC),
                    "open": 100.0,
                    "high": 105.0,
                    "low": 99.0,
                    "close": 104.0,
                    "volume": 1234,
                }
            ]
        )


class _FakeFundamentalMetrics:
    def __init__(self):
        self.calls = []

    def metrics(self, *, symbol, provider):
        self.calls.append((symbol, provider))
        return _FakeResponse(
            [
                {
                    "symbol": symbol,
                    "period_ending": date(2024, 12, 31),
                    "market_cap": 350000000000.0,
                }
            ]
        )


class _FakeNews:
    def __init__(self):
        self.calls = []

    def company(self, *, symbol, provider):
        self.calls.append(("company", symbol, provider))
        return _FakeResponse(
            [
                {
                    "title": "AAPL news",
                    "url": "https://example.com/aapl",
                    "date": datetime(2024, 1, 2, tzinfo=UTC),
                    "source": "openbb",
                }
            ]
        )

    def world(self, *, provider):
        self.calls.append(("world", None, provider))
        return _FakeResponse([])


class _FakeEconomy:
    def __init__(self):
        self.calls = []

    def calendar(self, *, provider, start_date=None, end_date=None):
        self.calls.append(provider)
        self.windows = getattr(self, "windows", []) + [(start_date, end_date)]
        return _FakeResponse(
            [
                {
                    "event": "Non-Farm Payrolls",
                    "date": datetime(2024, 1, 5, tzinfo=UTC),
                    "country": "US",
                    "importance": "high",
                    "actual": 225.0,
                    "forecast": 200.0,
                    "previous": 180.0,
                }
            ]
        )


class _FakeEquityCalendar:
    def __init__(self):
        self.calls = []

    def earnings(self, *, provider, start_date=None, end_date=None):
        self.calls.append((provider, start_date, end_date))
        return _FakeResponse(
            [
                {
                    "symbol": "AAPL",
                    "report_date": datetime(2024, 1, 22, tzinfo=UTC),
                    "eps_actual": 1.5,
                    "eps_consensus": 1.4,
                },
                {"symbol": "MSFT", "report_date": datetime(2024, 1, 23, tzinfo=UTC), "eps_consensus": float("nan")},
            ]
        )


class _FakeObb:
    def __init__(self):
        self.equity = type("Equity", (), {})()
        self.equity.price = _FakeEquityPrice()
        self.equity.fundamental = _FakeFundamentalMetrics()
        self.equity.calendar = _FakeEquityCalendar()
        self.news = _FakeNews()
        self.economy = _FakeEconomy()
        self.coverage = type("Coverage", (), {})()
        self.coverage.commands = {
            ".equity.price.historical": ["yfinance", "fmp"],
            ".equity.fundamental.metrics": ["yfinance", "sec"],
            ".news.company": ["yfinance", "benzinga"],
            ".news.world": ["yfinance", "benzinga", "fmp"],
            ".economy.calendar": ["fmp", "fred"],
            ".equity.calendar.earnings": ["fmp"],
        }


def _provider(client=None, provider="yfinance"):
    return OpenBBProvider(client=client or _FakeObb(), provider=provider)


def test_openbb_history_is_normalized_without_exposing_openbb_types():
    provider: MarketDataProvider = _provider()

    bars = provider.get_ohlcv_history(
        "AAPL",
        datetime(2024, 1, 1, tzinfo=UTC),
        datetime(2024, 1, 3, tzinfo=UTC),
    )

    assert len(bars) == 1
    assert bars[0].symbol == "AAPL"
    assert bars[0].timestamp == datetime(2024, 1, 2, tzinfo=UTC)
    assert bars[0].close == Decimal("104.0")
    assert bars[0].volume == Decimal("1234")
    assert bars[0].source == "openbb:yfinance"


def test_openbb_history_translates_weekly_interval_to_vendor_spelling():
    """Canonical "1w" is sent to OpenBB/vendor as "1W"; returned bar keeps "1w"."""
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="yfinance")

    bars = provider.get_ohlcv_history(
        "AAPL",
        datetime(2024, 1, 1, tzinfo=UTC),
        datetime(2024, 1, 8, tzinfo=UTC),
        interval="1w",
    )

    # The call to the vendor uses the vendor spelling "1W".
    (_symbol, _start, _end, _provider, interval), = obb.equity.price.calls
    assert interval == "1W"
    # The returned PriceBar keeps the canonical interval "1w".
    assert len(bars) == 1
    assert bars[0].interval == "1w"


def test_openbb_history_normalizes_date_values():
    class DateResponse:
        def to_df(self):
            return [
                {
                    "date": date(2024, 1, 2),
                    "open": 100,
                    "high": 105,
                    "low": 99,
                    "close": 104,
                    "volume": 1234,
                }
            ]

    class DateEquityPrice:
        def historical(self, *, symbol, start_date, end_date, provider, interval):
            return DateResponse()

    obb = _FakeObb()
    obb.equity.price = DateEquityPrice()
    provider = OpenBBProvider(client=obb, provider="yfinance")

    bars = provider.get_ohlcv_history(
        "AAPL",
        datetime(2024, 1, 1, tzinfo=UTC),
        datetime(2024, 1, 3, tzinfo=UTC),
    )

    assert bars[0].timestamp == datetime(2024, 1, 2, tzinfo=UTC)


def test_openbb_history_uses_vendor_per_call():
    """The vendor is passed per call; default is the configured instance."""
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="yfinance")

    provider.get_ohlcv_history(
        "AAPL", datetime(2024, 1, 1, tzinfo=UTC), datetime(2024, 1, 3, tzinfo=UTC)
    )
    provider.get_ohlcv_history(
        "MSFT",
        datetime(2024, 1, 1, tzinfo=UTC),
        datetime(2024, 1, 3, tzinfo=UTC),
        provider="fmp",
    )

    calls = obb.equity.price.calls
    assert calls[0][3] == "yfinance"  # default instance
    assert calls[1][3] == "fmp"       # override per call


def test_openbb_fundamentals_shape_matches_yahoo_contract():
    """get_fundamentals returns FundamentalObservation like the former Yahoo adapter."""
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="yfinance")

    observations = provider.get_fundamentals("AAPL")

    assert len(observations) == 1
    obs = observations[0]
    assert isinstance(obs, FundamentalObservation)
    assert obs.symbol == "AAPL"
    assert obs.metric == "market_cap"
    assert obs.value == Decimal("350000000000.0")
    assert obs.source == "openbb:yfinance"
    assert obs.observed_at.tzinfo is not None
    assert obb.equity.fundamental.calls == [("AAPL", "yfinance")]


def test_openbb_fundamentals_uses_configured_vendor():
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="sec")
    provider.get_fundamentals("AAPL")
    assert obb.equity.fundamental.calls == [("AAPL", "sec")]


def test_openbb_econ_calendar_uses_configured_vendor():
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="fred")
    result = provider.get_econ_calendar()

    assert len(result) == 1
    assert result[0]["kind"] == "macro"
    assert result[0]["ts"] == "2024-01-05T00:00:00+00:00"
    assert result[0]["source"] == "openbb:fred"
    assert obb.economy.calls == ["fred"]


def test_openbb_earnings_calendar_uses_configured_vendor():
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="fmp")
    result = provider.get_earnings_calendar(tickers=["AAPL"])

    assert len(result) == 1
    assert result[0]["kind"] == "earnings"
    assert result[0]["ticker"] == "AAPL"
    assert result[0]["source"] == "openbb:fmp"
    assert result[0]["forecast"] == 1.4
    # The vendor works for date windows; the ticker filter is applied here.
    (vendor, start, end), = obb.equity.calendar.calls
    assert vendor == "fmp" and start and end and start < end


def test_openbb_econ_calendar_merges_vendors_and_skips_failures():
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="fred,missing")
    result = provider.get_econ_calendar()
    # "missing" does not serve the route: it is skipped, fred responds.
    assert [r["source"] for r in result] == ["openbb:fred"]


def test_openbb_news_routes_company_and_world():
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="yfinance")

    by_symbol = provider.get_news(symbol="AAPL")
    assert len(by_symbol) == 1
    assert by_symbol[0]["headline"] == "AAPL news"
    assert obb.news.calls[0] == ("company", "AAPL", "yfinance")

    world = provider.get_news()
    assert world == ()
    assert obb.news.calls[1] == ("world", None, "yfinance")


def test_openbb_unknown_route_raises_clear_error():
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="yfinance")
    with pytest.raises(OpenBBGatewayError, match="Unknown OpenBB route"):
        provider._gateway.run("nonexistent.route.example", "yfinance")


def test_openbb_provider_that_does_not_serve_route_raises():
    obb = _FakeObb()
    provider = OpenBBProvider(client=obb, provider="sec")
    # sec does not serve equity.price.historical in the fake catalog.
    with pytest.raises(OpenBBGatewayError, match="does not serve the route"):
        provider._gateway.run("equity.price.historical", "sec")
