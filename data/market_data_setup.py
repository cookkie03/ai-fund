"""Builds the data cache with its OpenBB vendors per data kind, and the adapter agents read market data through."""

from __future__ import annotations

import logging
import os
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from config.defaults import DEFAULT_DATA_VENDORS
from config.office_settings import (
    OfficeSettings,
    load_office_settings,
)
from config.settings_store import get_nested
from data.cache import DataCache, NoVendorError
from data.contracts import DataVendor
from data.issuer_siblings import IssuerSiblings
from data.openbb_gateway import openbb_credentials
from data.price_window import parse_ts
from data.symbols import SymbolResolver
from storage.office_db import OfficeDB

logger = logging.getLogger(__name__)


class CacheMarketDataAdapter:
    """Adapts DataCache into the MarketData protocol expected by AgentEnvironment."""

    def __init__(self, cache: DataCache) -> None:
        self.cache = cache

    def quote(self, symbol: str) -> dict[str, Any]:
        """Latest daily bar as a quote. Raises if no real data exists: never invents a price."""
        bars = self.cache.get("prices_ohlcv", key=symbol.upper(), interval="1d")
        if not bars:
            raise RuntimeError(f"no price data available for {symbol.upper()}")
        latest = bars[-1]
        return {
            "symbol": symbol.upper(),
            "price": float(latest["c"]),
            "close": float(latest["c"]),
            "high": float(latest["h"]),
            "low": float(latest["l"]),
            "volume": float(latest["v"]),
            "ts": latest.get("ts"),
        }

    def ohlcv(
        self, symbol: str, interval: str = "1d", limit: int = 100
    ) -> list[dict[str, Any]]:
        """Most recent `limit` bars in ascending time order."""
        bars = list(self.cache.get("prices_ohlcv", key=symbol.upper(), interval=interval))
        return bars[-limit:] if limit > 0 else bars

    def news(
        self, symbol: str | None = None, theme: str | None = None, limit: int = 10
    ) -> list[dict[str, Any]]:
        key = symbol.upper() if symbol else (theme or "macro")
        return self._rows("news", key)[:limit]

    # Vendor errors propagate from here on too: an agent must not read "source down" as "no data".

    def ratings(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        return self._rows("ratings", symbol.upper())

    def insiders(self, symbol: str, limit: int = 20) -> list[dict[str, Any]]:
        return self._rows("insider", symbol.upper())[:limit]

    def financials(self, symbol: str) -> dict[str, Any]:
        """Latest balance sheet, income statement and cash flow; a ticker without them says so."""
        return self._latest("fundamentals", symbol.upper())

    def ratios(self, symbol: str) -> dict[str, Any]:
        """Latest valuation, margin and debt ratios; a ticker without ratios says so."""
        return self._latest("ratios", symbol.upper())

    def earnings_dates(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        return self._rows("earnings", symbol.upper())

    def macro(self, series_id: str) -> list[dict[str, Any]] | dict[str, Any]:
        return self._rows("macro_series", series_id)

    def econ_calendar(self, limit: int = 20) -> list[dict[str, Any]]:
        """The next events, soonest first; the ones already published are left out."""
        now = self.cache.clock()
        return [r for r in self._rows("econ_calendar") if parse_ts(r["event_ts"]) >= now][:limit]

    def sector_perf(self) -> list[dict[str, Any]] | dict[str, Any]:
        return self._rows("sector_performance")

    def _latest(self, kind: str, symbol: str) -> dict[str, Any]:
        """Newest row of a kind, or an explicit "missing"; ``data_json`` repeats ``data`` and is left out."""
        rows = self._rows(kind, symbol)
        if not rows:
            return {"symbol": symbol, "missing": f"no {kind} available for this ticker"}
        return {name: value for name, value in rows[0].items() if name != "data_json"}

    def _rows(self, kind: str, key: str | None = None) -> list[dict[str, Any]]:
        """Cached rows of a kind; empty when no vendor is configured for it."""
        try:
            return list(self.cache.get(kind, key=key))
        except NoVendorError:
            return []


def _make_earnings_fetcher(method: Any) -> Any:
    """Adapts ``get_earnings_calendar`` to the DataCache fetcher contract.

    The cache calls ``fetcher(symbol)`` for kind ``earnings``: it translates
    the symbol into the ``tickers`` list of the OpenBB command.
    """

    def fetcher(symbol: str | None = None, **kwargs: Any) -> Any:
        tickers = [symbol] if symbol else None
        return method(tickers=tickers)

    return fetcher


def build_data_cache(db: OfficeDB, env: Mapping[str, str] | None = None) -> DataCache:
    """Lazily imports data providers and populates DataCache.

    All data covered by OpenBB (OHLCV prices, fundamentals, macro calendar and
    earnings calendar) goes through OpenBB, never through direct Yahoo adapters.
    The vendor per data type is read from the office settings (keys
    ``data.vendor.*``, section ``data``, apply ``restart``), defaulting to
    yfinance where applicable. The ``DATA_PRICES_PROVIDER`` switch no longer
    exists.

    News stays on Alpaca + RSS unless ``data.vendor.news`` selects an OpenBB
    vendor.
    """
    providers: dict[str, Callable[..., Any]] = {}
    env_map = os.environ if env is None else env

    # Vendor per data type from office settings; built-in defaults when a key is unset or unreadable.
    vendors = dict(DEFAULT_DATA_VENDORS)
    try:
        from config.settings_store import SettingsStore

        toml_path = Path("config/office.toml")
        defaults = load_office_settings(toml_path) if toml_path.is_file() else OfficeSettings()
        # Choices made in the cockpit (settings_versions in the DB) prevail over the defaults.
        active = SettingsStore(db, defaults).active_dict()
        vendors.update(
            {kind: str(get_nested(active, f"data.vendor.{kind}") or default) for kind, default in DEFAULT_DATA_VENDORS.items()}
        )
    except Exception:
        logger.exception("Vendor settings unreadable: using the default vendors %s", DEFAULT_DATA_VENDORS)
        vendors = dict(DEFAULT_DATA_VENDORS)
    vendor_prices = vendors["prices"]
    vendor_fundamentals = vendors["fundamentals"]
    vendor_news = vendors["news"]
    vendor_macro = vendors["macro_calendar"]
    vendor_earnings = vendors["earnings_calendar"]
    vendor_macro_series = vendors["macro_series"]
    vendor_fx = vendors["fx"]
    vendor_insider = vendors["insider"]
    vendor_ratios = vendors["ratios"]
    vendor_ratings = vendors["ratings"]
    vendor_securities = vendors["securities"]
    vendor_sector_perf = vendors["sector_performance"]

    # Shared objects for this account, built before the OpenBB try block so
    # they are available to the news branch even when OpenBB is unavailable.
    # SymbolResolver has no OpenBB dependency. The issuer-siblings loader
    # imports OpenBB lazily, so a missing OpenBB just means no siblings.
    symbol_resolver = SymbolResolver(conn=db.connection)

    def _load_sec_issuer_map() -> list[dict[str, Any]]:
        from openbb import obb as _obb

        from data.openbb_gateway import OpenBBGateway

        return OpenBBGateway(_obb).run("equity.search", "sec", query="")

    issuer_siblings = IssuerSiblings(conn=db.connection, loader=_load_sec_issuer_map)

    try:
        from openbb import obb

        from data.providers.openbb import OpenBBProvider
        from data.refresh import adapt_market_data_provider

        account_credentials = openbb_credentials(env_map)

        def make_provider(vendor_name: str, **options: str) -> DataVendor:
            return OpenBBProvider(
                client=obb,
                provider=vendor_name,
                credentials=account_credentials,
                symbol_resolver=symbol_resolver,
                **options,
            )

        # OHLCV prices (default yfinance, keyless).
        prov = make_provider(vendor_prices)
        providers["prices_ohlcv"] = adapt_market_data_provider(prov)
        logger.info("provider prices: openbb:%s", vendor_prices)

        # Financial statements (default sec, keyless).
        fund_prov = make_provider(vendor_fundamentals)
        providers["fundamentals"] = fund_prov.get_fundamentals
        logger.info("provider fundamentals: openbb:%s", vendor_fundamentals)

        # Macro calendars (default nasdaq) and earnings (default nasdaq),
        # both without paid keys.
        providers["econ_calendar"] = make_provider(vendor_macro).get_econ_calendar
        providers["earnings"] = _make_earnings_fetcher(
            make_provider(vendor_earnings).get_earnings_calendar
        )
        logger.info("provider calendars: macro openbb:%s, earnings openbb:%s", vendor_macro, vendor_earnings)

        # Macro series basket: FRED (fred_series) when the account holds a
        # fred_api_key, otherwise keyless OECD / Federal Reserve / IMF.
        # FX rates come with the same basket, stored as series ids FX_*, from their own vendor.
        ms_prov = make_provider(vendor_macro_series, fx_provider=vendor_fx)
        providers["macro_series"] = ms_prov.get_macro_series
        logger.info(
            "provider macro_series: openbb:%s (fred=%s), fx openbb:%s",
            vendor_macro_series, bool(account_credentials.get("fred_api_key")), vendor_fx,
        )

        # Per-ticker fundamental/ownership/profile kinds.
        providers["insider"] = make_provider(vendor_insider).get_insider
        logger.info("provider insider: openbb:%s", vendor_insider)
        providers["ratios"] = make_provider(vendor_ratios).get_ratios
        logger.info("provider ratios: openbb:%s", vendor_ratios)
        providers["ratings"] = make_provider(vendor_ratings).get_ratings
        logger.info("provider ratings: openbb:%s", vendor_ratings)
        providers["securities"] = make_provider(vendor_securities).get_securities
        logger.info("provider securities: openbb:%s", vendor_securities)

        # Sector performance (SPDR ETF returns, yfinance, keyless).
        providers["sector_performance"] = make_provider(vendor_sector_perf).get_sector_performance
        logger.info("provider sector_performance: openbb:%s", vendor_sector_perf)
    except Exception as exc:
        logger.warning("provider OpenBB unavailable: %s", exc)

    # News: Alpaca + RSS by default, OpenBB only if a vendor is selected.
    if vendor_news != "alpaca":
        try:
            from openbb import obb as _obb

            from data.providers.openbb import OpenBBProvider
            from data.refresh import adapt_news_provider

            news_prov = OpenBBProvider(
                client=_obb,
                provider=vendor_news,
                credentials=openbb_credentials(env_map),
                symbol_resolver=symbol_resolver,
            )
            providers["news"] = adapt_news_provider(
                news_prov, siblings=issuer_siblings.siblings
            )
            logger.info("provider news: openbb:%s", vendor_news)
        except Exception as exc:
            logger.warning("provider news OpenBB unavailable: %s", exc)
    else:
        try:
            from data.providers.alpaca_news import AlpacaNewsProvider
            from data.refresh import adapt_news_provider

            api_key = env_map.get("ALPACA_API_KEY", "")
            secret_key = env_map.get("ALPACA_SECRET_KEY", "")
            if not (api_key and secret_key):
                raise RuntimeError("ALPACA_API_KEY/ALPACA_SECRET_KEY missing")
            from alpaca.data.historical.news import NewsClient

            news_prov = AlpacaNewsProvider(NewsClient(api_key=api_key, secret_key=secret_key))
            providers["news"] = adapt_news_provider(
                news_prov, siblings=issuer_siblings.siblings
            )
        except Exception as exc:
            logger.warning("provider news unavailable: %s", exc)

    return DataCache(db=db, providers=providers)
