"""Test per data.openbb_gateway: routing, errori, credenziali, normalizzazione date."""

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
    # I tipi OpenBB non escono: solo dizionari.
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
    with pytest.raises(OpenBBGatewayError, match="Campo di credenziale OpenBB sconosciuto"):
        gw.apply_credentials({"campo_inesistente": "x"})


def test_gateway_unknown_route_raises():
    gw = _gateway()
    with pytest.raises(OpenBBGatewayError, match="Route OpenBB sconosciuta"):
        gw.run("nessuna.route", "yfinance")


def test_gateway_provider_that_does_not_serve_route_raises():
    gw = _gateway()
    # "fred" non serve equity.price.historical nel catalogo finto.
    with pytest.raises(OpenBBGatewayError, match="non serve la route"):
        gw.run("equity.price.historical", "fred")


def test_gateway_route_with_leading_dot_is_accepted():
    gw = _gateway()
    records = gw.run(".equity.price.historical", "yfinance", symbol="AAPL")
    assert len(records) == 1


def test_gateway_execution_failure_is_not_silent():
    gw = _gateway()

    def failing(*, symbol, provider, **kwargs):
        raise RuntimeError("rete caduta")

    gw._obb.equity.price.historical = failing  # noqa: SLF001
    with pytest.raises(OpenBBGatewayError, match="Esecuzione OpenBB fallita"):
        gw.run("equity.price.historical", "yfinance", symbol="AAPL")
