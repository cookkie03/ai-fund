"""Built-in defaults used when neither the cockpit settings nor the environment provide a value."""

from __future__ import annotations

from datetime import timedelta
from decimal import Decimal

# Runtime API: the server binds every interface in the container; local clients reach it on loopback.
DEFAULT_API_HOST = "0.0.0.0"
DEFAULT_API_PORT = 8765
DEFAULT_RUNTIME_URL = f"http://127.0.0.1:{DEFAULT_API_PORT}"

# Price bar sizes the product offers, from the shortest to the longest, with how long one bar lasts.
# A bar size is not a period: "5Y" or "YTD" is how much history a chart shows, not a bar.
BAR_TIMEFRAMES: dict[str, timedelta] = {
    "1m": timedelta(minutes=1),
    "5m": timedelta(minutes=5),
    "15m": timedelta(minutes=15),
    "30m": timedelta(minutes=30),
    "1h": timedelta(hours=1),
    "1d": timedelta(days=1),
    "1w": timedelta(weeks=1),
}

# Market shock alert: the move from the previous close, up or down, that wakes the Market Analyst.
# SPY follows the US stock market; TLT holds long US government bonds and falls when rates rise.
# A move twice as large wakes it a second time on the same day.
MARKET_SHOCK_THRESHOLDS: dict[str, Decimal] = {"SPY": Decimal("0.02"), "TLT": Decimal("0.015")}

# OpenBB vendor per data kind (settings key ``data.vendor.<kind>``) when the settings do not name one.
DEFAULT_DATA_VENDORS: dict[str, str] = {
    "prices": "yfinance",
    "fundamentals": "sec",
    "news": "alpaca",
    "macro_calendar": "nasdaq,fred,bea,federal_reserve",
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
