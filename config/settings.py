"""Connection settings read from environment variables or the ``.env`` file, checked at load time."""

from __future__ import annotations

from pydantic import SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from config.defaults import DEFAULT_API_HOST, DEFAULT_API_PORT


class Settings(BaseSettings):
    """One field per environment variable with the same name: ``llm_model`` reads ``LLM_MODEL``.

    A field with a default is optional. ``SecretStr`` hides the value when it is printed.
    """

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    alpaca_trading_url: str
    alpaca_api_key: SecretStr | None = None
    alpaca_secret_key: SecretStr | None = None
    llm_base_url: str | None = None
    llm_api_key: SecretStr | None = None
    llm_model: str | None = None
    ai_fund_db: str | None = None
    ai_fund_api_host: str = DEFAULT_API_HOST
    ai_fund_api_port: int = DEFAULT_API_PORT

    @model_validator(mode="after")
    def require_complete_alpaca_credentials(self) -> Settings:
        """Alpaca needs both keys: one without the other is a configuration mistake."""
        if (self.alpaca_api_key is None) != (self.alpaca_secret_key is None):
            missing = "ALPACA_SECRET_KEY" if self.alpaca_api_key is not None else "ALPACA_API_KEY"
            raise ValueError(f"{missing} must be set when Alpaca credentials are configured")
        return self
