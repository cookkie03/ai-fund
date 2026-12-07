"""Data refresh routines and provider adapter protocols.

Pre-fetches financial data for watchlist and portfolio according to per-kind TTLs.
Reuses existing providers (openbb, alpaca, yahoo) ONLY via adapter protocols,
without importing heavy SDKs at module import time.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterable, Sequence
from datetime import UTC, datetime
from typing import Any, Protocol

from .adaptive import AdaptiveScheduler
from .cache import DataCache


class MarketDataProtocol(Protocol):
    """Protocol for OHLCV market data providers."""

    def get_ohlcv_history(
        self,
        symbol: str,
        start: datetime,
        end: datetime,
        interval: str = "1d",
    ) -> Any: ...


class FundamentalsProtocol(Protocol):
    """Protocol for fundamental data providers."""

    def get_fundamentals(self, symbol: str) -> Any: ...


class NewsProtocol(Protocol):
    """Protocol for news data providers."""

    def get_news(self, symbol: str, start: datetime, end: datetime) -> Any: ...


def adapt_market_data_provider(provider: Any) -> Callable[..., Any]:
    """Wrap a MarketDataProtocol instance into a DataCache fetcher callable."""

    def fetcher(symbol: str, **kwargs: Any) -> Any:
        interval = kwargs.get("interval", "1d")
        now = datetime.now(UTC)
        start = kwargs.get("start")
        end = kwargs.get("end")
        if end is None:
            end = now
        if start is None:
            # Default to 30 days of history for pre-fetch
            start = end - (
                kwargs.get("delta")
                if "delta" in kwargs
                else datetime.resolution * 0
                + (
                    datetime.fromtimestamp(end.timestamp() - 30 * 86400, tz=UTC)
                    - datetime.fromtimestamp(0, tz=UTC)
                )
            )
        return provider.get_ohlcv_history(symbol=symbol, start=start, end=end, interval=interval)

    return fetcher


def adapt_fundamentals_provider(provider: Any) -> Callable[..., Any]:
    """Wrap a FundamentalsProtocol instance into a DataCache fetcher callable."""

    def fetcher(symbol: str, **kwargs: Any) -> Any:
        if hasattr(provider, "get_fundamentals"):
            return provider.get_fundamentals(symbol)
        if callable(provider):
            return provider(symbol, **kwargs)
        raise ValueError(f"Object {provider} cannot be adapted as a fundamentals provider")

    return fetcher


def adapt_news_provider(provider: Any) -> Callable[..., Any]:
    """Wrap a NewsProtocol instance into a DataCache fetcher callable."""

    def fetcher(symbol: str, **kwargs: Any) -> Any:
        now = datetime.now(UTC)
        start = kwargs.get("start")
        end = kwargs.get("end") or now
        if start is None:
            start = datetime.fromtimestamp(end.timestamp() - 7 * 86400, tz=UTC)
        if hasattr(provider, "get_news"):
            return provider.get_news(symbol=symbol, start=start, end=end)
        if callable(provider):
            return provider(symbol, start=start, end=end, **kwargs)
        raise ValueError(f"Object {provider} cannot be adapted as a news provider")

    return fetcher


def adapt_insider_provider(provider: Any) -> Callable[..., Any]:
    """Wrap an OpenBBProvider insider fetcher into a DataCache fetcher callable."""

    def fetcher(symbol: str, **kwargs: Any) -> Any:
        if hasattr(provider, "get_insider"):
            return provider.get_insider(symbol)
        if callable(provider):
            return provider(symbol, **kwargs)
        raise ValueError(f"Object {provider} cannot be adapted as an insider provider")

    return fetcher


def adapt_ratios_provider(provider: Any) -> Callable[..., Any]:
    """Wrap an OpenBBProvider ratios fetcher into a DataCache fetcher callable."""

    def fetcher(symbol: str, **kwargs: Any) -> Any:
        if hasattr(provider, "get_ratios"):
            return provider.get_ratios(symbol)
        if callable(provider):
            return provider(symbol, **kwargs)
        raise ValueError(f"Object {provider} cannot be adapted as a ratios provider")

    return fetcher


def adapt_ratings_provider(provider: Any) -> Callable[..., Any]:
    """Wrap an OpenBBProvider ratings fetcher into a DataCache fetcher callable."""

    def fetcher(symbol: str, **kwargs: Any) -> Any:
        if hasattr(provider, "get_ratings"):
            return provider.get_ratings(symbol)
        if callable(provider):
            return provider(symbol, **kwargs)
        raise ValueError(f"Object {provider} cannot be adapted as a ratings provider")

    return fetcher


def adapt_securities_provider(provider: Any) -> Callable[..., Any]:
    """Wrap an OpenBBProvider securities fetcher into a DataCache fetcher callable."""

    def fetcher(symbol: str, **kwargs: Any) -> Any:
        if hasattr(provider, "get_securities"):
            return provider.get_securities(symbol)
        if callable(provider):
            return provider(symbol, **kwargs)
        raise ValueError(f"Object {provider} cannot be adapted as a securities provider")

    return fetcher


TICKER_KINDS: tuple[str, ...] = (
    "prices_ohlcv",
    "news",
    "fundamentals",
    "ratings",
    "ratios",
    "earnings",
    "insider",
    "securities",
)

MARKET_KINDS: tuple[str, ...] = (
    "econ_calendar",
    "sector_performance",
    "macro_series",
)


def discover_tickers(cache: DataCache) -> list[str]:
    """Watchlist plus portfolio tickers known to the office DB."""
    db_tickers: set[str] = set()
    for w in cache.db.list_watchlist():
        t = w.get("ticker", "").strip().upper()
        if t:
            db_tickers.add(t)

    snapshot = cache.db.latest_portfolio_snapshot()
    if snapshot and snapshot.get("positions_json"):
        try:
            positions = json.loads(snapshot["positions_json"])
            for p in positions:
                if isinstance(p, dict):
                    sym = p.get("ticker") or p.get("symbol")
                    if sym:
                        db_tickers.add(str(sym).strip().upper())
        except Exception:
            pass
    return sorted(db_tickers)


def refresh_watchlist_and_portfolio(
    cache: DataCache,
    tickers: Sequence[str] | Iterable[str] | None = None,
    force: bool = False,
    kinds: Sequence[str] | None = None,
    scheduler: AdaptiveScheduler | None = None,
) -> dict[str, Any]:
    """Pre-fetch financial data for watchlist and portfolio tickers.

    Without a scheduler each kind follows its cache TTL. With an adaptive
    scheduler only the items it reports due are fetched (and paused vendors are
    skipped); ``force`` fetches everything regardless.
    If tickers is None, discovers tickers from watchlist and portfolio snapshots in OfficeDB.
    """
    if tickers is not None:
        target_tickers = sorted(set(t.strip().upper() for t in tickers if t and t.strip()))
    else:
        target_tickers = discover_tickers(cache)

    selected_ticker_kinds = [
        k for k in TICKER_KINDS if kinds is None or k in kinds
    ]
    selected_market_kinds = [
        k for k in MARKET_KINDS if kinds is None or k in kinds
    ]

    refreshed = 0
    stale = 0
    skipped = 0
    not_due = 0
    errors: list[dict[str, Any]] = []
    results: dict[str, dict[str, str]] = {}

    def fetch(kind: str, key: str | None) -> Any:
        """One extraction: adaptive when a scheduler is given, TTL otherwise."""
        if scheduler is None:
            return cache.get(kind, key=key, force=force)
        scheduler.mark_attempt(kind, key)
        try:
            cached = cache.get(kind, key=key, force=True)
        except Exception as exc:
            scheduler.record_result(kind, exc)
            raise
        scheduler.record_result(kind, None)
        return cached

    def due(kind: str, key: str | None) -> bool:
        return scheduler is None or force or scheduler.is_due(kind, key)

    for ticker in target_tickers:
        results[ticker] = {}
        for kind in selected_ticker_kinds:
            if kind not in cache.providers:
                skipped += 1
                continue
            if not due(kind, ticker):
                not_due += 1
                results[ticker][kind] = "not_due"
                continue
            try:
                cached = fetch(kind, ticker)
                if cached.stale:
                    stale += 1
                    results[ticker][kind] = "stale"
                else:
                    refreshed += 1
                    results[ticker][kind] = "ok"
            except Exception as exc:
                errors.append({"ticker": ticker, "kind": kind, "error": str(exc)})
                results[ticker][kind] = f"error: {exc}"

    for kind in selected_market_kinds:
        if kind not in cache.providers:
            skipped += 1
            continue
        if not due(kind, None):
            not_due += 1
            continue
        try:
            cached = fetch(kind, None)
            if cached.stale:
                stale += 1
            else:
                refreshed += 1
        except Exception as exc:
            errors.append({"ticker": None, "kind": kind, "error": str(exc)})

    if scheduler is not None:
        scheduler.flush()

    return {
        "tickers": target_tickers,
        "refreshed": refreshed,
        "stale": stale,
        "skipped": skipped,
        "not_due": not_due,
        "errors": errors,
        "results": results,
    }
