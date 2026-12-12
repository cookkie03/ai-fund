"""IssuerSiblings: the other listings of the same issuer (share classes, foreign lines), learned from SEC data and cached in the DB."""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

from data.symbols import CLASS_SEPARATORS, symbol_variants

logger = logging.getLogger(__name__)

_LOADER_BACKOFF_HOURS = 6
_MAX_SIBLINGS = 5
_SEC_MAP_REFRESH_DAYS = 7
_SIBLINGS_STATE_KEY = "issuer.siblings.v2"


def _root(symbol: str) -> str:
    """Leading part of a symbol before any class/series separator."""
    for i, ch in enumerate(symbol):
        if ch in CLASS_SEPARATORS:
            return symbol[:i]
    return symbol


def _same_root(a: str, b: str) -> bool:
    """True when two symbols share their root: a common prefix of at least
    three characters, or the whole shorter root when it is shorter than that."""
    ra, rb = _root(a.strip().upper()), _root(b.strip().upper())
    need = min(3, len(ra), len(rb))
    if need == 0:
        return False
    common = 0
    for x, y in zip(ra, rb, strict=False):
        if x != y:
            break
        common += 1
    return common >= need


class IssuerSiblings:
    """Discovers sibling share classes of the same issuer from the SEC issuer map.

    Sibling classes share the same CIK. The map is derived from SEC rows
    (supplied by ``loader``) and matched through :func:`symbol_variants`, so the
    SEC spelling may differ from the canonical symbol. Results are returned in
    the canonical symbol's separator style and persisted (only for symbols
    actually asked) in ``system_state`` so a restart does not need the SEC call
    for known symbols. Never raises to callers.
    """

    def __init__(
        self,
        conn: sqlite3.Connection | None,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        loader: Callable[[], list[dict[str, Any]]] | None = None,
    ) -> None:
        self._conn = conn
        self._clock = clock
        self._loader = loader
        # canonical symbol -> list of sibling symbols (canonical style).
        self._map: dict[str, list[str]] = {}
        # In-memory SEC issuer map, loaded lazily.
        self._sec_map_cache: list[dict[str, Any]] | None = None
        self._sec_loaded_at: datetime | None = None
        # Loader backoff: after a failure, do not retry before this instant.
        self._loader_failure_until: datetime | None = None
        self._dirty = False
        self._ensure_table()
        self._load()

    # --- persistence -----------------------------------------------------

    def _ensure_table(self) -> None:
        """Create ``system_state`` if missing (read-only connections skip)."""
        if self._conn is None:
            return
        try:
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS system_state ("
                "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL)"
            )
            self._conn.commit()
        except sqlite3.Error:
            pass

    def _load(self) -> None:
        """Load the persisted sibling map and loader backoff from system_state."""
        if self._conn is None:
            return
        try:
            row = self._conn.execute(
                "SELECT value FROM system_state WHERE key = ?", (_SIBLINGS_STATE_KEY,)
            ).fetchone()
            if row and row[0]:
                data = json.loads(row[0])
                self._map = data.get("map", {})
                raw = data.get("loader_failure_until")
                if raw:
                    try:
                        self._loader_failure_until = datetime.fromisoformat(
                            raw.replace("Z", "+00:00")
                        )
                    except (ValueError, AttributeError):
                        pass
        except (sqlite3.Error, json.JSONDecodeError, KeyError):
            # Corrupt or missing data: start fresh.
            self._map = {}
            self._loader_failure_until = None

    def _save(self) -> None:
        """Persist the map to system_state if dirty."""
        if self._conn is None or not self._dirty:
            return
        now = self._clock()
        now_iso = now.isoformat().replace("+00:00", "Z")
        payload = {
            "map": self._map,
            "loader_failure_until": (
                self._loader_failure_until.isoformat().replace("+00:00", "Z")
                if self._loader_failure_until
                else None
            ),
        }
        try:
            self._conn.execute(
                "INSERT INTO system_state (key, value, updated_ts) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
                (_SIBLINGS_STATE_KEY, json.dumps(payload), now_iso),
            )
            self._conn.commit()
            self._dirty = False
        except sqlite3.Error:
            pass  # Best effort persistence.

    # --- SEC issuer map --------------------------------------------------

    def _sec_rows(self) -> list[dict[str, Any]] | None:
        """Return the in-memory SEC issuer map, loading/refreshing lazily.

        Returns ``None`` when the loader is in backoff or failed and no fresh
        map is available. Never raises.
        """
        now = self._clock()
        if (
            self._sec_map_cache is not None
            and self._sec_loaded_at is not None
            and now - self._sec_loaded_at < timedelta(days=_SEC_MAP_REFRESH_DAYS)
        ):
            return self._sec_map_cache
        # In backoff: do not call the loader.
        if (
            self._loader_failure_until is not None
            and now < self._loader_failure_until
        ):
            return None
        if self._loader is None:
            return None
        try:
            rows = self._loader()
        except Exception:  # noqa: BLE001 - loader failure must never propagate
            logger.warning("issuer sibling loader failed; no siblings until retry")
            self._loader_failure_until = now + timedelta(hours=_LOADER_BACKOFF_HOURS)
            self._dirty = True
            self._save()
            return None
        self._sec_map_cache = [dict(r) for r in rows]
        self._sec_loaded_at = now
        self._loader_failure_until = None
        self._dirty = True
        self._save()
        return self._sec_map_cache

    # --- public API ------------------------------------------------------

    def siblings(self, symbol: str) -> list[str]:
        """Return sibling share classes of the same issuer, in canonical style.

        Known symbols are returned from the persisted map without touching the
        SEC loader. Unknown symbols are derived from the SEC issuer map.
        """
        canonical = symbol.strip().upper()
        if not canonical:
            return []

        # Known symbol: return persisted siblings without touching the SEC map.
        if canonical in self._map:
            return list(self._map[canonical])

        rows = self._sec_rows()
        if not rows:
            return []

        result = self._compute_siblings(canonical, rows)
        self._map[canonical] = result
        self._dirty = True
        self._save()
        return result

    def _compute_siblings(
        self, canonical: str, rows: list[dict[str, Any]]
    ) -> list[str]:
        variants = symbol_variants(canonical)
        variant_set = set(variants)

        # Canonical base + separator, used to rewrite siblings to canonical style.
        used_sep = None
        for sep in CLASS_SEPARATORS:
            if sep in canonical:
                used_sep = sep
                break
        canonical_base = ""
        if used_sep is not None:
            parts = canonical.split(used_sep, 1)
            if len(parts) == 2 and parts[0] and parts[1]:
                canonical_base = parts[0]

        # Find the CIK of the canonical symbol via variant matching.
        cik = None
        for r in rows:
            sec_sym = str(r.get("symbol", "")).strip().upper()
            if sec_sym and sec_sym in variant_set:
                cik = str(r.get("cik", "")).strip()
                break
        if not cik:
            return []

        # Collect other tickers with the same CIK, excluding the symbol itself
        # and its variants (same class under another separator spelling).
        result: list[str] = []
        seen: set[str] = set()
        for r in rows:
            sec_sym = str(r.get("symbol", "")).strip().upper()
            if not sec_sym:
                continue
            if str(r.get("cik", "")).strip() != cik:
                continue
            if sec_sym in variant_set:
                continue
            # Same CIK is not enough: an issuer may also file unrelated products
            # (notes, ETNs) under other roots. A share class keeps the root.
            if not _same_root(canonical, sec_sym):
                continue
            rewritten = self._rewrite_to_canonical_style(
                sec_sym, canonical_base, used_sep
            )
            if rewritten not in seen:
                seen.add(rewritten)
                result.append(rewritten)
        result.sort()
        return result[:_MAX_SIBLINGS]

    @staticmethod
    def _rewrite_to_canonical_style(
        sec_sym: str, canonical_base: str, used_sep: str | None
    ) -> str:
        """Rewrite ``sec_sym`` to the canonical symbol's separator style."""
        if used_sep is not None and canonical_base:
            for sep in CLASS_SEPARATORS:
                if sep in sec_sym:
                    parts = sec_sym.split(sep, 1)
                    if len(parts) == 2 and parts[0] and parts[1]:
                        return canonical_base + used_sep + parts[1]
                    break
        # Plain canonical: return the sibling as the SEC writes it (uppercased).
        return sec_sym

    def flush(self) -> None:
        """Force persist any pending changes."""
        self._save()
