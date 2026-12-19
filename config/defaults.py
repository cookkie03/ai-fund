"""Built-in defaults used when neither the cockpit settings nor the environment provide a value."""

from __future__ import annotations

# Runtime API: the server binds every interface in the container; local clients reach it on loopback.
DEFAULT_API_HOST = "0.0.0.0"
DEFAULT_API_PORT = 8765
DEFAULT_RUNTIME_URL = f"http://127.0.0.1:{DEFAULT_API_PORT}"

# LLM used by an agent that has no saved configuration.
DEFAULT_LLM_MODEL = "my-combo"
DEFAULT_LLM_ENDPOINT = "http://localhost:20128/v1"
DEFAULT_LLM_EFFORT = "medium"
# curiuosi questi, non penso si potranno tenere dei valori di default, non così

# OpenBB vendor per data kind (settings key ``data.vendor.<kind>``) when the settings do not name one.
DEFAULT_DATA_VENDORS: dict[str, str] = {
    "prices": "yfinance",
    "fundamentals": "yfinance",
    "news": "alpaca",
    "macro_calendar": "nasdaq",
    "earnings_calendar": "nasdaq",
    "macro_series": "fred",
    "fx": "yfinance",
    "insider": "sec",
    "ratios": "yfinance",
    "ratings": "yfinance",
    "securities": "yfinance",
    "sector_performance": "yfinance",
}

# Longest wait for one OpenBB call, and for the lock that serializes calls across accounts.
DEFAULT_OPENBB_CALL_TIMEOUT_S = 60.0
