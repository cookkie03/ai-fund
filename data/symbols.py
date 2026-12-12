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

logger = logging.getLogger(__name__)

# Separator chars that may denote a share class / series in the canonical form.
CLASS_SEPARATORS = (".", "-", "/", " ")

# Key in system_state for persisting the learned spellings map.
_STATE_KEY = "symbol.resolver.v1"

# Key in system_state for persisting the per-symbol issuer sibling map.

# The in-memory SEC issuer map is refreshed after this many days.
# After a loader failure, wait this many hours before retrying.
# Maximum number of siblings returned per symbol.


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
    for sep in CLASS_SEPARATORS:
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
    for sep in CLASS_SEPARATORS:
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


def ensure_system_state_table(conn: sqlite3.Connection | None) -> None:
    """Create ``system_state`` if missing; no-op without a connection or on a read-only one."""
    if conn is None:
        return
    try:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS system_state ("
            "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL)"
        )
        conn.commit()
    except sqlite3.Error:
        # Read-only connections (the cockpit read model) cannot create tables; the writer does.
        pass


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
        ensure_system_state_table(self._conn)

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


