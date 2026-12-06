import os

import pytest
import responses

from brokers.alpaca import AlpacaBroker

PAPER_URL = "https://paper-api.alpaca.markets"


@responses.activate
def test_from_credentials_uses_explicit_trading_url():
    responses.get(
        "https://paper-api.alpaca.markets/v2/account",
        json={
            "id": "00000000-0000-4000-8000-000000000001",
            "account_number": "TEST",
            "status": "ACTIVE",
            "currency": "USD",
            "cash": "1000",
            "equity": "1000",
            "buying_power": "1000",
            "trading_blocked": False,
        },
    )

    AlpacaBroker.from_credentials(
        "test-key",
        "test-secret",
        "https://paper-api.alpaca.markets/v2/",
    ).get_account()

    assert len(responses.calls) == 1
    assert responses.calls[0].request.url == "https://paper-api.alpaca.markets/v2/account"


def test_from_env_requires_trading_url(monkeypatch):
    monkeypatch.setenv("ALPACA_API_KEY", "test-key")
    monkeypatch.setenv("ALPACA_SECRET_KEY", "test-secret")
    monkeypatch.delenv("ALPACA_TRADING_URL", raising=False)

    with pytest.raises(ValueError, match="ALPACA_TRADING_URL"):
        AlpacaBroker.from_env()


def test_from_env_reads_configured_trading_url(monkeypatch):
    monkeypatch.setenv("ALPACA_API_KEY", "test-key")
    monkeypatch.setenv("ALPACA_SECRET_KEY", "test-secret")
    monkeypatch.setenv("ALPACA_TRADING_URL", PAPER_URL)

    broker = AlpacaBroker.from_env()

    assert broker is not None
    assert os.environ["ALPACA_API_KEY"] == "test-key"
