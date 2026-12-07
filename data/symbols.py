"""Symbol resolver: discovers vendor-specific spellings per canonical symbol.

Provides deterministic variant generation from symbol structure (no ticker-specific
lists) and a persistent resolver that remembers working spellings per vendor.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

logger = logging.getLogger(__name__)

# Separator chars that may denote a share class / series in the canonical form.
_CLASS_SEPARATORS = (".", "-", "/", " ")

# Key in system_state for persisting the learned spellings map.
_STATE_KEY = "symbol.resolver.v1"

# Key in system_state for persisting the per-symbol issuer sibling map.
_SIBLINGS_STATE_KEY = "issuer.siblings.v2"

# The in-memory SEC issuer map is refreshed after this many days.
_SEC_MAP_REFRESH_DAYS = 7
# After a loader failure, wait this many hours before retrying.
_LOADER_BACKOFF_HOURS = 6
# Maximum number of siblings returned per symbol.
_MAX_SIBLINGS = 5


def symbol_variants(symbol: str) -> list[str]:
    """Generate deterministic spelling variants for a canonical symbol.

    The canonical symbol is always first. Then, if the symbol contains a
    class/series separator among ".", "-", "/", " ", produce the same symbol
    with each other separator and with no separator. Uppercase and strip always.
    Deterministic order, no duplicates.

    Args:
        symbol: Canonical symbol (e.g. "XYZ.A", "XYZ-A", "XYZ/A", "XYZ")

    Returns:
        List of variants, canonical first.
    """
    canonical = symbol.strip().upper()
    if not canonical:
        return []

    # Find which separator (if any) is used in the canonical symbol.
    used_sep = None
    for sep in _CLASS_SEPARATORS:
        if sep in canonical:
            used_sep = sep
            break

    # If no separator, only the canonical form exists.
    if used_sep is None:
        return [canonical]

    # Split into base and suffix.
    parts = canonical.split(used_sep, 1)
    if len(parts) != 2 or not parts[0] or not parts[1]:
        # Malformed (e.g., "." or "A."), treat as no separator.
        return [canonical]

    base, suffix = parts

    variants: list[str] = [canonical]
    seen = {canonical}

    # Generate variants with each other separator + no separator.
    for sep in _CLASS_SEPARATORS:
        if sep == used_sep:
            continue
        variant = base + sep + suffix
        if variant not in seen:
            seen.add(variant)
            variants.append(variant)

    # No separator variant.
    no_sep = base + suffix
    if no_sep not in seen:
        variants.append(no_sep)

    return variants


def _root(symbol: str) -> str:
    """Leading part of a symbol before any class/series separator."""
    for i, ch in enumerate(symbol):
        if ch in _CLASS_SEPARATORS:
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


class SymbolResolver:
    """Resolves canonical symbols to vendor-specific spellings.

    Learns which spelling works per (vendor, canonical_symbol) and persists
    the map in the office DB's system_state table (JSON). With conn=None,
    works purely in-memory (for tests).
    """

    def __init__(
        self,
        conn: sqlite3.Connection | None,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._conn = conn
        self._clock = clock
        self._map: dict[str, dict[str, str]] = {}  # vendor -> {canonical: spelling}
        self._failure_cache: dict[str, datetime] = {}  # vendor|canonical -> until_ts
        self._dirty = False
        self._ensure_table()
        self._load()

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
        """Load persisted map from system_state."""
        if self._conn is None:
            return
        try:
            row = self._conn.execute(
                "SELECT value FROM system_state WHERE key = ?", (_STATE_KEY,)
            ).fetchone()
            if row and row[0]:
                data = json.loads(row[0])
                self._map = data.get("map", {})
                # Load failure cache with parsed timestamps.
                raw_failures = data.get("failures", {})
                for key, ts_str in raw_failures.items():
                    try:
                        self._failure_cache[key] = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                    except (ValueError, AttributeError):
                        pass
        except (sqlite3.Error, json.JSONDecodeError, KeyError):
            # Corrupt or missing data: start fresh.
            self._map = {}
            self._failure_cache = {}

    def _save(self) -> None:
        """Persist map to system_state if dirty."""
        if self._conn is None or not self._dirty:
            return
        now = self._clock()
        now_iso = now.isoformat().replace("+00:00", "Z")
        failures_serializable = {
            k: v.isoformat().replace("+00:00", "Z") for k, v in self._failure_cache.items()
        }
        payload = {
            "map": self._map,
            "failures": failures_serializable,
        }
        try:
            self._conn.execute(
                "INSERT INTO system_state (key, value, updated_ts) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
                (_STATE_KEY, json.dumps(payload), now_iso),
            )
            self._conn.commit()
            self._dirty = False
        except sqlite3.Error:
            pass  # Best effort persistence.

    def _failure_key(self, vendor: str, canonical: str) -> str:
        return f"{vendor}|{canonical}"

    def resolve(self, vendor: str, symbol: str) -> list[str]:
        """Return spellings to try in order for this vendor and canonical symbol.

        Order: remembered working spelling first (if any), then all variants.
        If a full scan failed within the last 24h, only the canonical is tried.
        """
        canonical = symbol.strip().upper()
        if not canonical:
            return []

        vendor = vendor.strip().lower()
        if not vendor:
            return [canonical]

        # Check if we have a remembered working spelling.
        vendor_map = self._map.get(vendor, {})
        remembered = vendor_map.get(canonical)
        variants = symbol_variants(canonical)

        # If we have a remembered spelling, put it first (if not already there).
        if remembered and remembered != canonical:
            # Move remembered to front, keep rest of variants order.
            ordered = [remembered] + [v for v in variants if v != remembered]
            return ordered

        # Check failure cache: if a full scan failed recently, only try canonical.
        failure_key = self._failure_key(vendor, canonical)
        until = self._failure_cache.get(failure_key)
        if until and until > self._clock():
            return [canonical]

        return variants

    def remember(self, vendor: str, symbol: str, spelling: str) -> None:
        """Record that `spelling` worked for `vendor` + `symbol`."""
        canonical = symbol.strip().upper()
        vendor = vendor.strip().lower()
        spelling = spelling.strip().upper()

        if not canonical or not vendor or not spelling:
            return

        # Only remember if it's a variant (not the canonical), to avoid clutter.
        if spelling == canonical:
            return

        vendor_map = self._map.setdefault(vendor, {})
        if vendor_map.get(canonical) != spelling:
            vendor_map[canonical] = spelling
            self._dirty = True
            logger.info("symbol %s resolved to %s for vendor %s", canonical, spelling, vendor)

        # Clear any failure cache for this pair since we found a working spelling.
        failure_key = self._failure_key(vendor, canonical)
        if failure_key in self._failure_cache:
            del self._failure_cache[failure_key]
            self._dirty = True

        self._save()

    def forget_failure(self, vendor: str, symbol: str, now: datetime | None = None) -> None:
        """Record that no spelling worked; wait 24h before retrying variants."""
        canonical = symbol.strip().upper()
        vendor = vendor.strip().lower()
        if not canonical or not vendor:
            return

        failure_key = self._failure_key(vendor, canonical)
        ts = (now or self._clock()) + timedelta(hours=24)
        self._failure_cache[failure_key] = ts
        self._dirty = True
        logger.warning("no spelling works for vendor %s symbol %s; retry in 24h", vendor, canonical)
        self._save()

    def flush(self) -> None:
        """Force persist any pending changes."""
        self._save()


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
        for sep in _CLASS_SEPARATORS:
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
            for sep in _CLASS_SEPARATORS:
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