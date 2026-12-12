"""Builds the data cache with its OpenBB vendors per data kind, and the adapter agents read market data through."""

from __future__ import annotations

import logging
import os
from collections.abc import Callable, Mapping
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any
from agents.backend import (
    AgentBackend,
    AgentSpec,
    OpenAICompatibleBackend,
)
from agents.fake_backend import ScriptedBackend
from agents.fallback import FallbackBackend, RoutingBackend, _llm_fallbacks
from config.office_settings import (
    OfficeSettings,
    load_office_settings,
    resolve_agent_llm,
)
from config.settings_store import get_nested
from data.cache import DataCache
from data.openbb_gateway import openbb_credentials
from data.symbols import IssuerSiblings, SymbolResolver
from execution.broker_adapters import AlpacaBracketAdapter, SafeBrokerReader
from execution.order_flow import OrderFlow
from execution.order_types import BracketBroker
from execution.trade_manager import TradeManager
from prompts.loader import load_prompt
from storage.office_db import OfficeDB
from storage.registry import RegistryWriter
from tools.environment import AgentEnvironment, BrokerReader, MarketData
from workflows.office import Office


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
        try:
            items = self.cache.get("news", key=key)
            return list(items)[:limit]
        except Exception as exc:
            logger.warning("data unavailable: %s", exc)
            return []

    def ratings(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("ratings", key=symbol.upper()))
        except Exception as exc:
            logger.warning("data unavailable: %s", exc)
            return []

    def insiders(self, symbol: str, limit: int = 20) -> list[dict[str, Any]]:
        try:
            return list(self.cache.get("insider", key=symbol.upper()))[:limit]
        except Exception as exc:
            logger.warning("data unavailable: %s", exc)
            return []

    def financials(self, symbol: str) -> dict[str, Any] | list[dict[str, Any]]:
        try:
            res = self.cache.get("fundamentals", key=symbol.upper())
            if len(res) > 0 and isinstance(res[0], dict):
                return res[0]
            return list(res)
        except Exception as exc:
            logger.warning("data unavailable: %s", exc)
            return {}

    def earnings_dates(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("earnings", key=symbol.upper()))
        except Exception as exc:
            logger.warning("data unavailable: %s", exc)
            return []

    def macro(self, series_id: str) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("macro_series", key=series_id))
        except Exception as exc:
            logger.warning("data unavailable: %s", exc)
            return []

    def econ_calendar(self, limit: int = 20) -> list[dict[str, Any]]:
        try:
            return list(self.cache.get("econ_calendar"))[:limit]
        except Exception as exc:
            logger.warning("data unavailable: %s", exc)
            return []

    def sector_perf(self) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("sector_performance"))
        except Exception:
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

    # Vendor per data type from office settings.
    try:
        from config.settings_store import SettingsStore

        toml_path = Path("config/office.toml")
        defaults = load_office_settings(toml_path) if toml_path.is_file() else OfficeSettings()
        # Choices made in the cockpit (settings_versions in the DB) prevail over the defaults.
        active = SettingsStore(db, defaults).active_dict()
        vendor_prices = str(get_nested(active, "data.vendor.prices") or "yfinance")
        vendor_fundamentals = str(get_nested(active, "data.vendor.fundamentals") or "yfinance")
        vendor_news = str(get_nested(active, "data.vendor.news") or "alpaca")
        vendor_macro = str(get_nested(active, "data.vendor.macro_calendar") or "nasdaq")
        vendor_earnings = str(get_nested(active, "data.vendor.earnings_calendar") or "nasdaq")
        vendor_macro_series = str(get_nested(active, "data.vendor.macro_series") or "fred")
        vendor_fx = str(get_nested(active, "data.vendor.fx") or "yfinance")
        vendor_insider = str(get_nested(active, "data.vendor.insider") or "sec")
        vendor_ratios = str(get_nested(active, "data.vendor.ratios") or "yfinance")
        vendor_ratings = str(get_nested(active, "data.vendor.ratings") or "yfinance")
        vendor_securities = str(get_nested(active, "data.vendor.securities") or "yfinance")
        vendor_sector_perf = str(get_nested(active, "data.vendor.sector_performance") or "yfinance")
    except Exception:
        vendor_prices = "yfinance"
        vendor_fundamentals = "yfinance"
        vendor_news = "alpaca"
        vendor_macro = "nasdaq"
        vendor_earnings = "nasdaq"
        vendor_macro_series = "fred"
        vendor_fx = "yfinance"
        vendor_insider = "sec"
        vendor_ratios = "yfinance"
        vendor_ratings = "yfinance"
        vendor_securities = "yfinance"
        vendor_sector_perf = "yfinance"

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
        from data.refresh import (
            adapt_fundamentals_provider,
            adapt_insider_provider,
            adapt_market_data_provider,
            adapt_ratings_provider,
            adapt_ratios_provider,
            adapt_securities_provider,
        )

        account_credentials = openbb_credentials(env_map)

        def make_provider(vendor_name: str) -> OpenBBProvider:
            return OpenBBProvider(
                client=obb,
                provider=vendor_name,
                credentials=account_credentials,
                symbol_resolver=symbol_resolver,
            )

        # OHLCV prices (default yfinance, keyless).
        prov = make_provider(vendor_prices)
        providers["prices_ohlcv"] = adapt_market_data_provider(prov)
        logger.info("provider prices: openbb:%s", vendor_prices)

        # Fundamentals (default yfinance, keyless).
        fund_prov = make_provider(vendor_fundamentals)
        providers["fundamentals"] = adapt_fundamentals_provider(fund_prov)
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
        ms_prov = make_provider(vendor_macro_series)
        providers["macro_series"] = ms_prov.get_macro_series
        logger.info("provider macro_series: openbb:%s (fred=%s)", vendor_macro_series, bool(account_credentials.get("fred_api_key")))

        # FX rates (yfinance, keyless) stored as macro series ids FX_*.
        providers["fx"] = make_provider(vendor_fx).get_fx_rates
        logger.info("provider fx: openbb:%s", vendor_fx)

        # Per-ticker fundamental/ownership/profile kinds.
        providers["insider"] = adapt_insider_provider(make_provider(vendor_insider))
        logger.info("provider insider: openbb:%s", vendor_insider)
        providers["ratios"] = adapt_ratios_provider(make_provider(vendor_ratios))
        logger.info("provider ratios: openbb:%s", vendor_ratios)
        providers["ratings"] = adapt_ratings_provider(make_provider(vendor_ratings))
        logger.info("provider ratings: openbb:%s", vendor_ratings)
        providers["securities"] = adapt_securities_provider(make_provider(vendor_securities))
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
