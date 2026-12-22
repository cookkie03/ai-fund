import pytest
from pydantic import ValidationError

from config.settings import Settings


def test_settings_use_safe_local_defaults(monkeypatch):
    for name in (
        "AI_FUND_DB",
        "AI_FUND_API_HOST",
        "AI_FUND_API_PORT",
        "ALPACA_API_KEY",
        "ALPACA_SECRET_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ALPACA_TRADING_URL", "https://api.alpaca.markets/v2")

    settings = Settings(_env_file=None)

    assert settings.ai_fund_db is None
    assert settings.ai_fund_api_host == "0.0.0.0"
    assert settings.ai_fund_api_port == 8765
    assert settings.alpaca_api_key is None
    assert settings.alpaca_secret_key is None


def test_settings_parse_runtime_environment(monkeypatch):
    monkeypatch.setenv("AI_FUND_DB", "/tmp/trading-agent.db")
    monkeypatch.setenv("AI_FUND_API_HOST", "[IP_REDACTED]")
    monkeypatch.setenv("AI_FUND_API_PORT", "8123")
    monkeypatch.setenv("ALPACA_API_KEY", "key")
    monkeypatch.setenv("ALPACA_SECRET_KEY", "secret")
    monkeypatch.setenv("ALPACA_TRADING_URL", "https://api.alpaca.markets/v2")

    settings = Settings(_env_file=None)

    assert settings.ai_fund_db == "/tmp/trading-agent.db"
    assert settings.ai_fund_api_host == "[IP_REDACTED]"
    assert settings.ai_fund_api_port == 8123
    assert settings.alpaca_api_key.get_secret_value() == "key"
    assert settings.alpaca_secret_key.get_secret_value() == "secret"


def test_settings_reject_partial_alpaca_credentials(monkeypatch):
    monkeypatch.setenv("ALPACA_API_KEY", "key")
    monkeypatch.setenv("ALPACA_TRADING_URL", "https://api.alpaca.markets/v2")
    monkeypatch.delenv("ALPACA_SECRET_KEY", raising=False)

    with pytest.raises(ValidationError, match="ALPACA_SECRET_KEY"):
        Settings(_env_file=None)
