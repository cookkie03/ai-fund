"""Refresh of watchlist and portfolio data, and the adapters between vendors and the data cache."""

from __future__ import annotations

import dataclasses
import json
import logging
from collections.abc import Callable, Iterable, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

from storage.office_db import OfficeDB

from .adaptive import AdaptiveScheduler
from .cache import DataCache
from .contracts import MarketDataProtocol, NewsProtocol

logger = logging.getLogger(__name__)


# History asked when nobody says from when: a week of news is what an agent reads at most.
NEWS_WINDOW = timedelta(days=7)


def adapt_market_data_provider(provider: MarketDataProtocol) -> Callable[..., Any]:
    """Turn a price vendor into the function DataCache calls, which passes the range to fetch."""

    def fetcher(symbol: str, start: datetime, end: datetime, interval: str = "1d") -> Any:
        return provider.get_ohlcv_history(symbol=symbol, start=start, end=end, interval=interval)

    return fetcher


def adapt_news_provider(provider: NewsProtocol, siblings: Callable[[str], list[str]] | None = None) -> Callable[..., Any]:
    """Wrap a NewsProtocol instance into a DataCache fetcher callable.

    When ``siblings`` is given, issuer-level news is fetched for the canonical
    symbol together with its sibling share classes (same CIK) so news tagged
    under a sibling class is not missed. Results are always stored under the
    canonical (watchlist/broker) symbol.

    - Multi-symbol providers (e.g. AlpacaNewsProvider): one call with
      ``[canonical, *siblings(canonical)]``.
    - Single-symbol providers (e.g. OpenBBProvider): canonical first, then each
      sibling in order, stopping at the first non-empty result.

    With ``siblings=None`` the existing behaviour is preserved exactly.
    """

    def _store_under_canonical(items: Any, canonical: str) -> Any:
        """Return items normalized so cache.py stores them under ``canonical``."""
        normalized: list[Any] = []
        for item in items:
            if isinstance(item, dict):
                row = dict(item)
                row["symbol"] = canonical
                normalized.append(row)
            elif hasattr(item, "symbol") and item.symbol not in (None, canonical):
                # Object with a symbol attribute differing from canonical:
                # convert to a dict and force the canonical symbol.
                if dataclasses.is_dataclass(item):
                    row = dict(dataclasses.asdict(item))
                else:
                    row = dict(vars(item))
                row["symbol"] = canonical
                normalized.append(row)
            else:
                # NewsItem (no symbol field) or similar: keep as-is; it lands
                # under the requested key, which is the canonical symbol.
                normalized.append(item)
        return normalized

    def _with_canonical_symbols(item: Any, alias: dict[str, str]) -> Any:
        """Add the canonical symbol next to any sibling symbol the item is tagged with."""
        symbols = item.get("symbols") if isinstance(item, dict) else getattr(item, "symbols", None)
        if not symbols or isinstance(symbols, str):
            return item
        tagged = [str(s).upper() for s in symbols]
        extra = [alias[s] for s in tagged if s in alias and alias[s] not in tagged]
        if not extra:
            return item
        merged = tuple(dict.fromkeys([*tagged, *extra]))
        if isinstance(item, dict):
            return {**item, "symbols": list(merged)}
        if dataclasses.is_dataclass(item):
            return dataclasses.replace(item, symbols=merged)
        return {**vars(item), "symbols": list(merged)}

    def batch_fetcher(symbols: list[str], start: datetime, end: datetime) -> Any:
        """Batch request (news ingestion job): one call for every symbol and its siblings."""
        canon = list(dict.fromkeys(s.strip().upper() for s in symbols if s and s.strip()))
        alias: dict[str, str] = {}
        if siblings is not None:
            for c in canon:
                for sib in siblings(c) or []:
                    alias.setdefault(sib.upper(), c)
        request = [*canon, *(s for s in alias if s not in canon)]
        if hasattr(provider, "get_news"):
            try:
                items = provider.get_news(symbol=request, start=start, end=end)
            except (TypeError, AttributeError):
                # Single-symbol provider: one canonical symbol at a time.
                items = [i for c in canon for i in fetcher(c, start=start, end=end)]
        elif callable(provider):
            items = provider(request, start=start, end=end)
        else:
            raise ValueError(f"Object {provider} cannot be adapted as a news provider")
        return [_with_canonical_symbols(i, alias) for i in items]

    def fetcher(symbol: str | list[str] | tuple[str, ...], **kwargs: Any) -> Any:
        # UTC is one instant, the same everywhere: the vendor's country does not change it.
        end = kwargs.get("end") or datetime.now(UTC)
        start = kwargs.get("start") or end - NEWS_WINDOW

        if isinstance(symbol, (list, tuple)):
            return batch_fetcher(list(symbol), start, end)

        if siblings is None:
            if hasattr(provider, "get_news"):
                return provider.get_news(symbol=symbol, start=start, end=end)
            if callable(provider):
                return provider(symbol, start=start, end=end, **kwargs)
            raise ValueError(f"Object {provider} cannot be adapted as a news provider")

        canonical = symbol.strip().upper()
        sibs = siblings(canonical) or []
        candidates = [canonical, *sibs]

        if hasattr(provider, "get_news"):
            # Multi-symbol providers (e.g. AlpacaNewsProvider): one call with
            # every candidate symbol. Single-symbol providers raise when handed
            # a list (e.g. ``symbol.strip()`` on a list) and fall through to the
            # per-symbol loop below.
            try:
                items = provider.get_news(symbol=candidates, start=start, end=end)
            except (TypeError, AttributeError):
                items = None
            if items is None:
                # Single-symbol provider: canonical first, then siblings, stop
                # at the first non-empty result.
                items = ()
                for s in candidates:
                    got = provider.get_news(symbol=s, start=start, end=end)
                    if got:
                        items = got
                        break
            return _store_under_canonical(items, canonical)

        if callable(provider):
            return _store_under_canonical(
                provider(canonical, start=start, end=end, **kwargs), canonical
            )
        raise ValueError(f"Object {provider} cannot be adapted as a news provider")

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


# News has its own job (runtime/news_job.py) and stream: refreshing it here too would fetch it twice.
SCHEDULED_KINDS: tuple[str, ...] = tuple(k for k in (*TICKER_KINDS, *MARKET_KINDS) if k != "news")


def discover_tickers(db: OfficeDB) -> list[str]:
    """Watchlist plus portfolio tickers known to the office DB."""
    db_tickers: set[str] = set()
    for w in db.list_watchlist():
        t = w.get("ticker", "").strip().upper()
        if t:
            db_tickers.add(t)

    snapshot = db.latest_portfolio_snapshot()
    if snapshot and snapshot.get("positions_json"):
        try:
            positions = json.loads(snapshot["positions_json"])
            for p in positions:
                if isinstance(p, dict):
                    sym = p.get("ticker") or p.get("symbol")
                    if sym:
                        db_tickers.add(str(sym).strip().upper())
        except Exception as err:
            logger.warning("Positions unreadable while listing tickers to refresh: %s", err)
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
        target_tickers = discover_tickers(cache.db)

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
    last_errors: dict[str, str | None] = {}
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
        # Old rows served after a failure are not a success: the vendor must still be paused.
        scheduler.record_result(kind, cached.error if cached.stale else None)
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
                last_errors.setdefault(kind, None)
                if cached.stale:
                    last_errors[kind] = f"{ticker}: {cached.error}"
                    stale += 1
                    results[ticker][kind] = "stale"
                else:
                    refreshed += 1
                    results[ticker][kind] = "ok"
            except Exception as exc:
                errors.append({"ticker": ticker, "kind": kind, "error": str(exc)})
                last_errors[kind] = f"{ticker}: {exc}"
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
            last_errors[kind] = str(cached.error) if cached.stale else None
            if cached.stale:
                stale += 1
            else:
                refreshed += 1
        except Exception as exc:
            errors.append({"ticker": None, "kind": kind, "error": str(exc)})
            last_errors[kind] = str(exc)

    if scheduler is not None:
        scheduler.flush()
        scheduler.record_errors(last_errors)

    return {
        "tickers": target_tickers,
        "refreshed": refreshed,
        "stale": stale,
        "skipped": skipped,
        "not_due": not_due,
        "errors": errors,
        "results": results,
    }
