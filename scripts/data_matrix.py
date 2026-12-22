"""Writes docs/data-matrix.md: every data kind, its real source, limits and freshness, read from the code.

Run it after changing a vendor, an interval or a route:

    uv run python -m scripts.data_matrix
"""

from __future__ import annotations

from datetime import timedelta
from pathlib import Path
from typing import Any

from config.defaults import DEFAULT_DATA_VENDORS
from data.adaptive import BASE_INTERVALS
from data.cache import DEFAULT_TTLS
from data.openbb_catalog import OpenBBCatalog, load_openbb_catalog

DOC = Path(__file__).resolve().parents[1] / "docs" / "data-matrix.md"

# What the code cannot say by itself. kind: (vendor setting, vendors that really answer, OpenBB commands, who reads it).
KINDS: dict[str, tuple[str, list[str], list[str], str]] = {
    "prices_ohlcv": ("prices", ["yfinance"], ["equity.price.historical"], "Technical, Risk, price and market shock alerts, chart, Risk Gate context"),
    "news": ("news", ["alpaca"], ["news.company"], "Sentiment, Market, News page"),
    "fundamentals": ("fundamentals", ["yfinance"], ["equity.fundamental.metrics"], "Fundamental (`financials`)"),
    "ratios": ("ratios", ["yfinance"], ["equity.fundamental.metrics"], "nobody yet"),
    "ratings": ("ratings", ["yfinance"], ["equity.estimates.consensus"], "Sentiment"),
    "insider": ("insider", ["sec"], ["equity.ownership.insider_trading"], "Sentiment"),
    "securities": ("securities", ["yfinance"], ["equity.profile"], "sector limits (Risk, Portfolio Manager), Portfolio page"),
    "earnings": ("earnings_calendar", ["nasdaq"], ["equity.calendar.earnings"], "Fundamental, earnings alerts, Calendar"),
    "econ_calendar": ("macro_calendar", ["nasdaq"], ["economy.calendar"], "Market, macro alerts, Calendar"),
    "macro_series": (
        "macro_series",
        ["fred", "federal_reserve", "oecd", "yfinance"],
        [
            "economy.fred_series", "fixedincome.rate.effr", "fixedincome.government.treasury_rates",
            "economy.cpi", "economy.unemployment", "economy.gdp.real", "currency.price.historical",
        ],
        "Market, briefing",
    ),
    "sector_performance": ("sector_performance", ["yfinance"], ["equity.price.historical"], "Market"),
}

# vendor: (cost, licence, limits). Checked on 2026-12-22 on the pages linked at the bottom of the document.
VENDORS: dict[str, tuple[str, str, str]] = {
    "yfinance": ("free", "unofficial Yahoo access, personal use", "not published; 1m bars 7 days, up to 90m 60 days, 1h 730 days"),
    "alpaca": ("free with an account", "no redistribution", "200 calls/min on Basic; usually 1 stream connection"),
    "sec": ("free", "public", "10 requests/s per user"),
    "nasdaq": ("free for the calendars", "unofficial website access", "not published; blocks bursts"),
    "fred": ("free with a key", "personal, non-commercial use", "120 requests/min"),
    "federal_reserve": ("free", "public", "not published"),
    "oecd": ("free", "OECD terms", "60 downloads/hour (one OECD page says 20)"),
}

# Optional by design: these vendors answer without the key OpenBB declares.
KEYLESS_USE = {"nasdaq"}

GAPS = """\
| Priority | Gap | Effect | Proposed step |
|---|---|---|---|
| 1 | `fundamentals` holds the market capitalisation only | the Fundamental analyst has no balance sheet, income or cash flow | fetch `equity.fundamental.balance`, `.income`, `.cash` (keyless from `sec` or `yfinance`) |
| 2 | Nasdaq, the only keyless macro calendar, does not rate the events | the keywords in the alert settings decide which ones wake the Market Analyst | check the real names and times (see data-acquisition.md) and tune the keywords |
| 3 | the agents' `ratios` tool reads `fundamentals`, not the `ratios` table | the ratios we fetch every day never reach an agent | make the tool read the table, together with gap 1 |
| 4 | no automatic change of vendor when one is down | old data marked stale until it recovers | decide a second vendor per kind; every full alternative for prices needs a paid or registered key |
| 5 | estimates, price targets per analyst, dividends and splits have no adapter | agents do not see them | after the MVP |
| 6 | prices and news are polled, not streamed | data up to one interval old | issue #85 |
| 7 | the `fx` vendor setting is ignored: rates always come from yfinance | a setting without effect | wire it or remove it |
"""


def load_catalog() -> OpenBBCatalog:
    """The catalog of the installed OpenBB, without network calls."""
    from openbb import obb

    return load_openbb_catalog(obb)


def _every(value: timedelta | None) -> str:
    if value is None:
        return "-"
    hours = value.total_seconds() / 3600
    if hours < 1:
        return f"{hours * 60:g} min"
    return f"{hours:g} h" if hours < 24 else f"{hours / 24:g} d"


def _table(header: list[str], rows: list[list[Any]]) -> str:
    lines = [header, ["---"] * len(header), *rows]
    return "\n".join("| " + " | ".join(str(cell) for cell in line) + " |" for line in lines)


def render(catalog: OpenBBCatalog) -> str:
    """The whole document as Markdown."""
    serving = {command.route: command.providers for command in catalog.commands}
    keys = {vendor.name: vendor.credentials for vendor in catalog.vendors}
    keys["alpaca"] = ["ALPACA_API_KEY", "ALPACA_SECRET_KEY"]

    kinds = []
    for kind, (setting, vendors, routes, readers) in KINDS.items():
        others = sorted({p for route in routes for p in serving[route]} - set(vendors))
        commands = ", ".join(f"`{route}`" for route in routes)
        if kind == "news":
            commands = f"Alpaca SDK; with another vendor {commands}"
        kinds.append([
            f"`{kind}`", readers, f"`{setting}` = {DEFAULT_DATA_VENDORS[setting]}", commands,
            ", ".join(others) or "none", _every(BASE_INTERVALS[kind]), _every(DEFAULT_TTLS[kind]),
        ])
    vendors_rows = []
    for name, (cost, licence, limits) in VENDORS.items():
        key = "none" if name in KEYLESS_USE or not keys[name] else ", ".join(f"`{k}`" for k in keys[name])
        vendors_rows.append([name, key, cost, licence, limits])

    return f"""# Data matrix

Generated by `uv run python -m scripts.data_matrix`: do not edit by hand. How the data moves is in
[data-acquisition.md](data-acquisition.md).

## What the agents and the runtime read

{_table(["Kind (DB table)", "Read by", "Vendor setting (default)", "Command", "Other vendors in OpenBB", "Refresh", "Old after"], kinds)}

- Every row keeps `source` (e.g. `openbb:yfinance`), `fetched_at` and `stale`.
- "Refresh" is the interval of the background job; daily prices follow the bar timeframe (1 h by default) and
  slow down to 4x when the market is closed or the price is far from any level.
- "Old after" applies when someone reads: past it, the read calls the vendor first. Intraday bars are old
  after one bar.
- `macro_series` uses FRED when the account has a key, otherwise the Federal Reserve, the OECD and yfinance.

## Vendors in use

{_table(["Vendor", "Key", "Cost", "Licence", "Limits"], vendors_rows)}

## Gaps, in order of priority

{GAPS}
## Sources of the vendor facts

- Yahoo ranges: [yfinance reference](https://ranaroussi.github.io/yfinance/reference/yfinance.price_history.html); see also [yahoo-finance.md](research/yahoo-finance.md)
- Alpaca: [About Market Data API](https://docs.alpaca.markets/docs/about-market-data-api), [WebSocket stream](https://docs.alpaca.markets/docs/streaming-market-data); see also [alpaca-data-vendor.md](research/alpaca-data-vendor.md)
- SEC: [developer resources](https://www.sec.gov/developer)
- FRED: [API errors](https://fred.stlouisfed.org/docs/api/fred/errors.html), [legal notices](https://fred.stlouisfed.org/legal/#fred-terms)
- OECD: [API best practices](https://www.oecd.org/en/data/insights/data-explainers/2024/11/Api-best-practices-and-recommendations.html)

Limits and terms can change: check them again before relying on a new vendor.
"""


if __name__ == "__main__":
    DOC.write_text(render(load_catalog()), encoding="utf-8")
    print(f"Written {DOC}")
