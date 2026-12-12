"""Test for data.openbb_gateway: routing, errors, credentials, date normalization."""

from datetime import UTC, date, datetime

import pytest

from data.openbb_gateway import OpenBBGateway, OpenBBGatewayError


class _FakeResponse:
    def __init__(self, records):
        self._records = records

    def to_df(self):
        return list(self._records)


class _FakeEquityPrice:
    def __init__(self):
        self.calls = []

    def historical(self, *, symbol, start_date=None, end_date=None, provider=None, interval="1d"):
        self.calls.append((symbol, start_date, end_date, provider, interval))
        return _FakeResponse(
            [
                {
                    "symbol": "AAPL",
                    "date": datetime(2024, 1, 2, tzinfo=UTC),
                    "open": 100.0,
                    "high": 105.0,
                    "low": 99.0,
                    "close": 104.0,
                    "volume": 1234,
                }
            ]
        )


class _FakeObb:
    def __init__(self):
        self.equity = type("Equity", (), {})()
        self.equity.price = _FakeEquityPrice()
        self.coverage = type("Coverage", (), {})()
        self.coverage.commands = {
            ".equity.price.historical": ["yfinance", "fmp"],
            ".economy.calendar": ["fmp", "fred"],
        }
        self.user = type("User", (), {})()
        self.user.credentials = type(  # noqa: SLF001
            "Credentials",
            (),
            {
                "fmp_api_key": None,
                "fred_api_key": None,
                "benzinga_api_key": None,
                "tiingo_token": None,
                "cftc_app_token": None,
            },
        )()


def _gateway():
    return OpenBBGateway(_FakeObb())


def test_gateway_run_returns_plain_records_with_utc_dates():
    gw = _gateway()
    records = gw.run(
        "equity.price.historical",
        "yfinance",
        symbol="AAPL",
        start_date="2024-01-01",
        end_date="2024-01-03",
        interval="1d",
    )

    assert len(records) == 1
    assert records[0]["symbol"] == "AAPL"
    assert records[0]["date"] == datetime(2024, 1, 2, tzinfo=UTC)
    assert records[0]["close"] == 104.0
    # OpenBB types don't come out: only dicts.
    assert isinstance(records, list) and isinstance(records[0], dict)
    assert gw._obb.equity.price.calls == [  # noqa: SLF001
        ("AAPL", "2024-01-01", "2024-01-03", "yfinance", "1d")
    ]


def test_gateway_date_normalized_from_naive_date():
    gw = _gateway()

    class DateResponse:
        def to_df(self):
            return [{"date": date(2024, 1, 2), "close": 105.0}]

    gw._obb.equity.price.historical = lambda *, symbol, start_date=None, end_date=None, provider=None, interval="1d": DateResponse()  # noqa: SLF001

    records = gw.run(
        "equity.price.historical",
        "yfinance",
        symbol="AAPL",
        start_date="2024-01-01",
        end_date="2024-01-03",
        interval="1d",
    )
    assert records[0]["date"] == datetime(2024, 1, 2, tzinfo=UTC)


def test_gateway_apply_credentials_sets_fields():
    gw = _gateway()
    gw.apply_credentials({"fmp_api_key": "abc123", "fred_api_key": "def456"})
    creds = gw._obb.user.credentials  # noqa: SLF001
    assert creds.fmp_api_key == "abc123"
    assert creds.fred_api_key == "def456"


def test_gateway_apply_credentials_rejects_unknown_field():
    gw = _gateway()
    with pytest.raises(OpenBBGatewayError, match="Unknown OpenBB credential field"):
        gw.apply_credentials({"campo_inesistente": "x"})


def test_gateway_unknown_route_raises():
    gw = _gateway()
    with pytest.raises(OpenBBGatewayError, match="Unknown OpenBB route"):
        gw.run("nonexistent.route", "yfinance")


def test_gateway_provider_that_does_not_serve_route_raises():
    gw = _gateway()
    # "fred" does not serve equity.price.historical in the fake catalog.
    with pytest.raises(OpenBBGatewayError, match="does not serve the route"):
        gw.run("equity.price.historical", "fred")


def test_gateway_route_with_leading_dot_is_accepted():
    gw = _gateway()
    records = gw.run(".equity.price.historical", "yfinance", symbol="AAPL")
    assert len(records) == 1


def test_gateway_execution_failure_is_not_silent():
    gw = _gateway()

    def failing(*, symbol, provider, **kwargs):
        raise RuntimeError("network down")

    gw._obb.equity.price.historical = failing  # noqa: SLF001
    with pytest.raises(OpenBBGatewayError, match="OpenBB execution failed"):
        gw.run("equity.price.historical", "yfinance", symbol="AAPL")


def test_a_hung_call_times_out_and_does_not_block_other_callers_forever():
    import threading
    import time

    release = threading.Event()
    obb = _FakeObb()
    original = obb.equity.price.historical

    def hanging_historical(**kwargs):
        if kwargs.get("symbol") == "HANG":
            release.wait(5)
        return original(**kwargs)

    obb.equity.price.historical = hanging_historical
    gw = OpenBBGateway(obb, call_timeout_s=0.2)
    outcomes: dict[str, object] = {}

    def call(symbol: str) -> None:
        try:
            outcomes[symbol] = gw.run("equity.price.historical", "yfinance", symbol=symbol)
        except OpenBBGatewayError as exc:
            outcomes[symbol] = exc

    hung = threading.Thread(target=call, args=("HANG",), daemon=True)
    hung.start()
    time.sleep(0.05)
    waiting = threading.Thread(target=call, args=("AAPL",), daemon=True)
    waiting.start()
    hung.join(2)
    waiting.join(2)
    try:
        assert not hung.is_alive() and not waiting.is_alive(), "a caller is still blocked on the OpenBB lock"
        assert isinstance(outcomes["HANG"], OpenBBGatewayError)
        assert isinstance(outcomes["AAPL"], OpenBBGatewayError)
    finally:
        release.set()
    # Once the hung call ends, the gateway works again.
    deadline = time.monotonic() + 2
    while True:
        try:
            assert gw.run("equity.price.historical", "yfinance", symbol="AAPL")[0]["symbol"] == "AAPL"
            break
        except OpenBBGatewayError:
            assert time.monotonic() < deadline
            time.sleep(0.05)
