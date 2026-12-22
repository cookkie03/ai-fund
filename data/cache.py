"""DB-first financial data cache backed by OfficeDB.

Implements DataCache with per-kind TTL policies, provider injection,
upserting without duplicates, and graceful stale fallback on provider failure.
"""

# Q (Luca): what is a data cache, and what do we need it for?
# A: a local copy of data that is slow or limited to fetch. Whoever needs data asks DataCache.get: if the
# copy in our DB is recent enough it answers at once, otherwise it calls the vendor and saves the answer.
# So ten agents reading AAPL cost one vendor call, and if the vendor is down we still have the last data,
# marked `stale` (old).

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable, Iterable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

from data.cache_writes import CacheWritesMixin, price_row
from data.price_window import (
    BAR_LENGTH,
    fetch_start,
    full_start,
    last_daily_close,
    parse_ts,
    was_restated,
)
from storage.office_db import OfficeDB

logger = logging.getLogger(__name__)

# 11 supported financial tables in OfficeDB
SUPPORTED_KINDS: frozenset[str] = frozenset(
    {
        "prices_ohlcv",
        "fundamentals",
        "ratios",
        "earnings",
        "ratings",
        "insider",
        "news",
        "macro_series",
        "econ_calendar",
        "sector_performance",
        "securities",
    }
)

# Default TTLs per spec:
# - OHLCV: intraday bars last one bar; daily bars one day (and until the next 16:00 ET close)
# - calendar, news: daily
# - fundamentals, ratings, ratios: weekly
# - earnings, insider: daily
# - sector_performance: daily
# - securities: 30 days
# - macro_series: default 30 days or by series frequency
DEFAULT_TTLS: dict[str, timedelta] = {
    "prices_ohlcv": timedelta(days=1),
    "news": timedelta(days=1),
    "econ_calendar": timedelta(days=1),
    "fundamentals": timedelta(days=7),
    "ratings": timedelta(days=7),
    "ratios": timedelta(days=7),
    "earnings": timedelta(days=1),
    "insider": timedelta(days=1),
    "sector_performance": timedelta(days=1),
    "securities": timedelta(days=30),
    "macro_series": timedelta(days=30),
}

# Known macro series frequencies
MACRO_SERIES_FREQUENCIES: dict[str, timedelta] = {
    "GDP": timedelta(days=90),
    "GDPC1": timedelta(days=90),
    "CPI": timedelta(days=30),
    "CPIAUCSL": timedelta(days=30),
    "CORE_CPI": timedelta(days=30),
    "UNRATE": timedelta(days=30),
    "PAYEMS": timedelta(days=30),
    "FEDFUNDS": timedelta(days=30),
    "PPI": timedelta(days=30),
    "DGS3M": timedelta(days=1),
    "DGS10": timedelta(days=1),
    "DGS2": timedelta(days=1),
    "DGS30": timedelta(days=1),
    "T10Y2Y": timedelta(days=1),
    "ICSA": timedelta(days=7),
    # FX rates (daily)
    "FX_EURUSD": timedelta(days=1),
    "FX_GBPUSD": timedelta(days=1),
    "FX_USDJPY": timedelta(days=1),
    "FX_USDCHF": timedelta(days=1),
    "FX_USDCAD": timedelta(days=1),
    "FX_AUDUSD": timedelta(days=1),
}

# Column that identifies the item (ticker, series, event...) in each table.
_KEY_COLUMN: dict[str, str] = {
    **dict.fromkeys(SUPPORTED_KINDS, "symbol"),
    "macro_series": "series_id",
    "econ_calendar": "event_id",
    "sector_performance": "sector",
}
_ORDER_BY: dict[str, str] = {
    **dict.fromkeys(SUPPORTED_KINDS, "ORDER BY id DESC"),
    "prices_ohlcv": "ORDER BY ts ASC",
    "macro_series": "ORDER BY ts ASC",
    "econ_calendar": "ORDER BY event_ts ASC",
    "news": "ORDER BY published_at DESC",
    "earnings": "ORDER BY date DESC",
    "insider": "ORDER BY transaction_date DESC",
    "securities": "",
}


class CachedData(list):
    """List of cached row records with metadata and convenient accessors."""

    def __init__(
        self,
        items: Iterable[dict[str, Any]] = (),
        stale: bool = False,
        source: str = "",
        fetched_at: str = "",
        kind: str = "",
        key: str | None = None,
        error: Exception | None = None,
    ) -> None:
        super().__init__(items)
        self.stale = stale
        self.source = source
        self.fetched_at = fetched_at
        self.kind = kind
        self.key = key
        self.error = error  # why the refresh failed, when the rows are stale

    def __getitem__(self, item: Any) -> Any:
        if isinstance(item, str):
            if item == "stale":
                return self.stale
            if item == "source":
                return self.source
            if item == "fetched_at":
                return self.fetched_at
            if item == "data":
                return list(self)
            if len(self) > 0 and isinstance(super().__getitem__(0), dict):
                first = super().__getitem__(0)
                if item in first:
                    return first[item]
            raise KeyError(item)
        return super().__getitem__(item)

    def get(self, key: str, default: Any = None) -> Any:
        try:
            return self[key]
        except (KeyError, IndexError):
            return default


def ensure_schema_compatibility(conn: sqlite3.Connection) -> list[str]:
    """Check OfficeDB schema and dynamically add any missing columns.

    Returns a list of schema mismatch messages describing added columns.
    """
    mismatches: list[str] = []

    # 1. prices_ohlcv: check for stale column
    ohlcv_cols = {row[1] for row in conn.execute("PRAGMA table_info(prices_ohlcv)").fetchall()}
    if "stale" not in ohlcv_cols:
        conn.execute("ALTER TABLE prices_ohlcv ADD COLUMN stale INTEGER NOT NULL DEFAULT 0")
        mismatches.append("prices_ohlcv: added missing 'stale' column")

    # 2. securities: check for source, fetched_at, stale
    sec_cols = {row[1] for row in conn.execute("PRAGMA table_info(securities)").fetchall()}
    if "source" not in sec_cols:
        conn.execute("ALTER TABLE securities ADD COLUMN source TEXT NOT NULL DEFAULT ''")
        mismatches.append("securities: added missing 'source' column")
    if "fetched_at" not in sec_cols:
        conn.execute("ALTER TABLE securities ADD COLUMN fetched_at TEXT NOT NULL DEFAULT ''")
        mismatches.append("securities: added missing 'fetched_at' column")
    if "stale" not in sec_cols:
        conn.execute("ALTER TABLE securities ADD COLUMN stale INTEGER NOT NULL DEFAULT 0")
        mismatches.append("securities: added missing 'stale' column")

    return mismatches


class NoVendorError(KeyError):
    """No vendor is configured for this kind and the DB holds nothing."""


class DataCache(CacheWritesMixin):
    """DB-first financial data cache.

    Reads data from OfficeDB tables. If missing or expired according to the TTL
    policy, calls the injected provider, upserts without duplicates, and records
    source and fetched_at. If fetch fails and cached data exists, returns cached data
    flagged stale=True; if nothing cached, re-raises the failure.
    Indicators are NOT stored.
    """

    def __init__(
        self,
        db: OfficeDB,
        providers: Mapping[str, Callable[..., Any]] | None = None,
        clock: Callable[[], datetime] | None = None,
        ttl_policy: Mapping[str, timedelta | int | float] | None = None,
        siblings: Callable[[str], list[str]] = lambda ticker: [],
    ) -> None:
        self.db = db
        self.siblings = siblings  # other share classes of the same company (GOOGL -> GOOG)
        self.providers: dict[str, Callable[..., Any]] = dict(providers or {})
        self.clock: Callable[[], datetime] = clock or (lambda: datetime.now(UTC))
        self.ttl_policy: dict[str, timedelta | int | float] = dict(ttl_policy or {})
        self.schema_mismatches = ensure_schema_compatibility(self.db.connection)

    def _now(self) -> datetime:
        now = self.clock()
        return now if now.tzinfo else now.replace(tzinfo=UTC)

    def _now_iso(self) -> str:
        return self._now().isoformat().replace("+00:00", "Z")

    def get(
        self,
        kind: str,
        key: str | None = None,
        force: bool = False,
        **kwargs: Any,
    ) -> CachedData:
        """Get financial data for kind and key, fetching via provider if missing or expired."""
        if kind == "indicators":
            raise ValueError(
                "Indicators are not stored in cache; calculate on the fly from OHLCV bars."
            )
        if kind not in SUPPORTED_KINDS:
            raise ValueError(
                f"Unsupported data kind: {kind}. Supported kinds: {sorted(SUPPORTED_KINDS)}"
            )

        if kind == "prices_ohlcv":
            kwargs.setdefault("interval", "1d")
        cached_rows = self._read_db(kind, key, **kwargs)
        is_missing = len(cached_rows) == 0

        expired = force or is_missing or self._is_expired(kind, key, cached_rows, **kwargs)
        has_stale_flag = any(bool(r.get("stale", 0)) for r in cached_rows)

        # Fresh cache hit
        if not expired and not has_stale_flag:
            return self._format_result(kind, key, cached_rows, stale=False)

        # Needs fetch
        fetcher = self.providers.get(kind)
        if fetcher is None:
            if cached_rows:
                return self._format_result(kind, key, cached_rows, stale=expired or has_stale_flag)
            raise NoVendorError(f"No provider registered for kind '{kind}' and no cached data exists.")

        try:
            if kind == "prices_ohlcv":
                self._refresh_prices(fetcher, str(key), cached_rows, kwargs["interval"])
            else:
                raw_data = fetcher(**kwargs) if key is None else fetcher(key, **kwargs)
                # One transaction: a crash halfway must not leave a partial answer that looks fresh.
                with self.db.transaction():
                    self._upsert(kind, key, raw_data)
            fresh_rows = self._read_db(kind, key, **kwargs)
            return self._format_result(kind, key, fresh_rows, stale=False)
        except Exception as exc:
            if cached_rows:
                logger.warning("Refreshing %s %s failed (%s): serving cached data marked stale", kind, key, exc)
                self._mark_stale(kind, key, **kwargs)
                stale_rows = self._read_db(kind, key, **kwargs)
                return self._format_result(kind, key, stale_rows, stale=True, error=exc)
            raise

    def _refresh_prices(
        self, fetcher: Callable[..., Any], symbol: str, stored: list[dict[str, Any]], interval: str
    ) -> None:
        """Ask only for the bars after the stored ones and merge them into the DB.

        When the vendor restated closed bars (stock split) the stored history is
        on another price scale: the whole window is fetched again and replaces it.
        """
        now = self._now()

        def rows_from(start: datetime) -> list[dict[str, Any]]:
            bars = fetcher(symbol, interval=interval, start=start, end=now)
            if not bars and stored:  # with nothing stored it is an answer: the vendor has no such ticker
                raise RuntimeError(f"The vendor returned no {interval} bars for {symbol}")
            return [price_row(bar, symbol, interval) for bar in bars]

        rows = rows_from(fetch_start(stored, interval, now))
        restated = was_restated(stored, rows)
        if restated:
            logger.info("%s %s bars were restated by the vendor: fetching the full history", symbol, interval)
            rows = rows_from(full_start(interval, now))
        if not rows:
            return
        with self.db.transaction():
            if restated:
                self._delete_prices(symbol, interval)
            self._store_prices(rows)

    def _where(self, kind: str, key: str | None, interval: str | None = None) -> tuple[str, list[Any]]:
        """SQL filter (and its parameters) of the rows that belong to one kind and key."""
        key_col = _KEY_COLUMN.get(kind)
        if key is None or key_col is None:
            return "", []
        if kind == "news":
            # News written by the ingestion job and the stream list their tickers in tickers_json.
            return "WHERE (symbol = ? OR tickers_json LIKE ?)", [key, f'%"{key}"%']
        if interval is not None:
            return f"WHERE {key_col} = ? AND interval = ?", [key, interval]
        return f"WHERE {key_col} = ?", [key]

    def _read_db(self, kind: str, key: str | None, **kwargs: Any) -> list[dict[str, Any]]:
        conn = self.db.connection
        where_sql, params = self._where(kind, key, kwargs.get("interval"))
        order_sql = _ORDER_BY[kind]

        query = f"SELECT * FROM {kind} {where_sql} {order_sql}"
        rows = conn.execute(query, params).fetchall()

        result: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            if "data_json" in d and d["data_json"]:
                try:
                    d["data"] = json.loads(d["data_json"])
                except json.JSONDecodeError as exc:
                    logger.warning("Cached %s %s has an unreadable data_json: %s", kind, key, exc)
            if "perf_json" in d and d["perf_json"]:
                try:
                    d["perf"] = json.loads(d["perf_json"])
                except json.JSONDecodeError as exc:
                    logger.warning("Cached %s %s has an unreadable perf_json: %s", kind, key, exc)
            result.append(d)
        return result

    def _is_expired(
        self, kind: str, key: str | None, rows: list[dict[str, Any]], interval: str = "1d"
    ) -> bool:
        fetched = [str(r["fetched_at"]) for r in rows if r.get("fetched_at")]
        if not fetched:
            return True
        try:
            latest = parse_ts(max(fetched))
        except ValueError:
            return True

        now = self._now()
        if kind == "prices_ohlcv":
            if interval in BAR_LENGTH:  # intraday: a new bar has closed since the last fetch
                return now - latest >= BAR_LENGTH[interval]
            if latest < last_daily_close(now):
                return True
        return now - latest >= self._resolve_ttl(kind, key)

    def _resolve_ttl(self, kind: str, key: str | None) -> timedelta:
        if key and f"{kind}:{key}" in self.ttl_policy:
            val = self.ttl_policy[f"{kind}:{key}"]
            return timedelta(seconds=val) if isinstance(val, (int, float)) else val

        if kind in self.ttl_policy:
            val = self.ttl_policy[kind]
            return timedelta(seconds=val) if isinstance(val, (int, float)) else val

        if kind == "macro_series" and key in MACRO_SERIES_FREQUENCIES:
            return MACRO_SERIES_FREQUENCIES[key]

        return DEFAULT_TTLS.get(kind, timedelta(days=1))

    def _format_result(
        self,
        kind: str,
        key: str | None,
        rows: list[dict[str, Any]],
        stale: bool,
        error: Exception | None = None,
    ) -> CachedData:
        for r in rows:
            r["stale"] = stale
        # Rows of one kind can come from different fetches: report the latest one.
        newest = max(rows, key=lambda r: str(r.get("fetched_at") or "")) if rows else {}
        return CachedData(
            items=rows,
            stale=stale,
            source=newest.get("source", ""),
            fetched_at=newest.get("fetched_at", ""),
            kind=kind,
            key=key,
            error=error,
        )
