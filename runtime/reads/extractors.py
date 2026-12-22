"""Data extractors: what each data kind fetches, from which vendor and on what schedule."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


class ExtractorReads:
    """Data extractors: what each data kind fetches, from which vendor and on what schedule."""

    def extractors(self) -> list[dict[str, Any]]:
        """Return extractor status per kind: vendor, last fetch, next due, rows,
        paused-until, last error.
        
        Used by the Settings data page "Extractors" table.
        """
        office = getattr(self._runtime, "office", None)
        if office is None:
            return []
        try:
            cache = office.data_cache
        except AttributeError:
            cache = None
        
        kinds = [
            "prices_ohlcv", "news", "fundamentals", "ratios", "ratings",
            "securities", "earnings", "insider", "macro_series",
            "sector_performance", "econ_calendar",
        ]
        
        results = []
        now = datetime.now(UTC)
        for kind in kinds:
            entry = self._extractors_kind_entry(cache, kind, now)
            results.append(entry)
        return results

    def _extractors_schedule(
        self, conn: Any, cache: Any, kind: str, now: datetime, entry: dict[str, Any]
    ) -> None:
        """Adaptive next due (earliest over the tracked tickers) and vendor pause."""
        try:
            from data.adaptive import AdaptiveScheduler
            from data.refresh import MARKET_KINDS, discover_tickers

            scheduler = AdaptiveScheduler(
                conn, clock=lambda: now, hours=self._runtime.office.settings.schedule
            )
            if kind in MARKET_KINDS:
                due = scheduler.next_due(kind, None, now)
            else:
                from data.adaptive import last_fetch

                tickers = discover_tickers(cache.db)
                due = scheduler.earliest_due(tickers, [kind], [], now)
                entry["tickers"] = len(tickers)
                entry["missing"] = [t for t in tickers if last_fetch(conn, kind, t) is None]
            if due is not None:
                entry["next_due"] = due.isoformat().replace("+00:00", "Z")
            entry["last_error"] = scheduler.errors().get(kind)
            paused = scheduler.backoff.paused_until(kind, now)
            if paused is not None:
                entry["paused_until"] = paused.isoformat().replace("+00:00", "Z")
                entry["last_error"] = scheduler.backoff.last_error(kind)
        except Exception as err:
            logger.debug("Extractor backoff state unreadable: %s", err)

    def _extractors_kind_entry(
        self, cache: Any, kind: str, now: datetime,
    ) -> dict[str, Any]:
        """Build one extractor table entry for a kind."""
        entry: dict[str, Any] = {
            "kind": kind,
            "vendor": "",
            "last_fetch": None,
            "next_due": None,
            "rows": 0,
            "paused_until": None,
            "last_error": None,
            "tickers": None,
            "missing": [],
        }
        
        if cache is None:
            return entry
        
        provider = cache.providers.get(kind)
        if provider is not None:
            # Try to extract vendor/source info from provider
            try:
                src = getattr(provider, "_provider", None) or getattr(provider, "_credentials", None)
                if isinstance(src, str):
                    entry["vendor"] = f"openbb:{src}"
                elif hasattr(provider, "__self__"):
                    entry["vendor"] = type(provider.__self__).__name__
            except Exception as err:
                logger.debug("Extractor vendor unknown: %s", err)
        
        # Read last fetch / row counts from DB
        conn = self._get_connection()
        try:
            if kind == "macro_series":
                row = conn.execute(
                    "SELECT COUNT(*) as cnt, MAX(fetched_at) as last_ts FROM macro_series WHERE stale = 0"
                ).fetchone()
            elif kind == "sector_performance":
                row = conn.execute(
                    "SELECT COUNT(*) as cnt, MAX(fetched_at) as last_ts FROM sector_performance WHERE stale = 0"
                ).fetchone()
            elif kind == "econ_calendar":
                row = conn.execute(
                    "SELECT COUNT(*) as cnt, MAX(fetched_at) as last_ts FROM econ_calendar WHERE stale = 0"
                ).fetchone()
            elif kind in ("prices_ohlcv", "fundamentals", "ratios", "ratings",
                          "earnings", "insider", "securities"):
                row = conn.execute(
                    f"SELECT COUNT(*) as cnt, MAX(fetched_at) as last_ts FROM {kind} WHERE stale = 0"
                ).fetchone()
            elif kind == "news":
                row = conn.execute(
                    "SELECT COUNT(*) as cnt, MAX(fetched_at) as last_ts FROM news WHERE stale = 0"
                ).fetchone()
            else:
                row = None
            
            if row:
                entry["rows"] = int(row["cnt"] or 0)
                last_ts = row["last_ts"]
                if last_ts:
                    entry["last_fetch"] = str(last_ts)
            self._extractors_schedule(conn, cache, kind, now, entry)
        finally:
            if self.db_path != ":memory:":
                conn.close()
        
        return entry
