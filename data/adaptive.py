"""Adaptive extractors: when each (kind, ticker) is due and which vendors are paused.

The wiki canvas wants extractors that adapt: prices and news of a name that is
held, or trading close to a level that matters (entry, stop, target), refresh
at their base interval; names far from any level slow down to 4x; 

outside US market hours prices and news back off to 4x as well.  #why??? we need to justify or change that, especially because I want to include different potential stock and assets (etf, commodities, bond, ...) from different countries, both taking info about them and trade them when possible

A vendor that answers with
a rate limit (HTTP 429/403, "rate limit") is paused with exponential backoff,
persisted in ``system_state`` so a restart does not hammer it again.

Pure logic over the office DB connection with an injected clock; the refresh
(``data/refresh.py``) asks it what is due and the ``DataRefreshJob`` sleeps
until the earliest due item.
"""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Callable, Iterable
from datetime import UTC, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

BASE_INTERVALS: dict[str, timedelta] = {
    "prices_ohlcv": timedelta(hours=1),  # replaced by the bar timeframe
    "news": timedelta(minutes=15),
    "fundamentals": timedelta(days=1),
    "ratios": timedelta(days=1),
    "ratings": timedelta(days=1),
    "securities": timedelta(days=1),
    "earnings": timedelta(days=1),
    "insider": timedelta(hours=12),
    "macro_series": timedelta(hours=6),
    "econ_calendar": timedelta(hours=6),
    "sector_performance": timedelta(hours=1),
} # per esempio, questa cosa spero diventi inutile con i nuovi estrattori nell'ottica di avere polling a tunnel diretto (con handshake inziale e scambio continuo senza dover fare richeiste)
URGENT_KINDS = frozenset({"prices_ohlcv", "news"})
NEAR_ATR = 1.0
FAR_ATR = 3.0
SLOW_FACTOR = 4.0
MIN_GAP = timedelta(minutes=1)
BACKOFF_START = timedelta(minutes=1)
BACKOFF_MAX = timedelta(hours=1)

_NY = ZoneInfo("America/New_York")
_OPEN, _CLOSE = time(9, 30), time(16, 0)
_RATE_LIMIT = re.compile(r"\b(429|403)\b|rate.?limit|too many requests", re.IGNORECASE)
_BACKOFF_KEY = "extractor.backoff."
_ATTEMPTS_KEY = "extractor.attempts"


def _utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _parse_ts(raw: Any) -> datetime | None:
    if not raw:
        return None
    try:
        return _utc(datetime.fromisoformat(str(raw).replace("Z", "+00:00")))
    except ValueError:
        return None


def is_market_open(now: datetime) -> bool:
    """US equity regular session, weekdays 9:30-16:00 New York (holidays ignored)."""
    local = _utc(now).astimezone(_NY)
    return local.weekday() < 5 and _OPEN <= local.time() < _CLOSE


def urgency_factor(distance_atr: float | None, held: bool) -> float:
    """1 when held or within 1 ATR of a level, 4 beyond 3 ATR, linear between.

    No known level (and not held) counts as far: a plain watchlist name.
    """
    if held:
        return 1.0
    if distance_atr is None or distance_atr >= FAR_ATR:
        return SLOW_FACTOR
    if distance_atr <= NEAR_ATR:
        return 1.0
    span = (distance_atr - NEAR_ATR) / (FAR_ATR - NEAR_ATR)
    return 1.0 + span * (SLOW_FACTOR - 1.0)


def interval_for(
    kind: str,
    *,
    now: datetime,
    held: bool = False,
    distance_atr: float | None = None,
    base: timedelta | None = None,
) -> timedelta:
    """Refresh interval of one (kind, ticker) item."""
    base = base or BASE_INTERVALS.get(kind, timedelta(hours=1))
    if kind not in URGENT_KINDS:
        return base
    if not is_market_open(now):
        return base * SLOW_FACTOR
    return base * urgency_factor(distance_atr, held)


def is_rate_limited(error: BaseException | str) -> bool:
    return bool(_RATE_LIMIT.search(str(error)))


class VendorBackoff:
    """Per-kind vendor pause after rate limits, persisted in ``system_state``."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn
        try:  # read-only connections (status endpoint) only read it
            self.conn.execute(
                "CREATE TABLE IF NOT EXISTS system_state ("
                "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_ts TEXT NOT NULL)"
            )
        except sqlite3.Error:
            pass

    def _load(self, kind: str) -> dict[str, Any] | None:
        row = self.conn.execute(
            "SELECT value FROM system_state WHERE key = ?", (_BACKOFF_KEY + kind,)
        ).fetchone()
        if not row:
            return None
        try:
            return json.loads(row[0])
        except (TypeError, ValueError):
            return None

    def _save(self, kind: str, value: dict[str, Any] | None, now: datetime) -> None:
        if value is None:
            self.conn.execute("DELETE FROM system_state WHERE key = ?", (_BACKOFF_KEY + kind,))
        else:
            self.conn.execute(
                "INSERT INTO system_state (key, value, updated_ts) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
                (_BACKOFF_KEY + kind, json.dumps(value), _utc(now).isoformat()),
            )
        self.conn.commit()

    def paused_until(self, kind: str, now: datetime) -> datetime | None:
        state = self._load(kind)
        until = _parse_ts(state.get("until")) if state else None
        return until if until and until > _utc(now) else None

    def last_error(self, kind: str) -> str | None:
        state = self._load(kind)
        return state.get("error") if state else None

    def record_failure(self, kind: str, error: BaseException | str, now: datetime) -> datetime:
        """Pause the vendor: 1 min, doubling up to 1 h while it keeps refusing."""
        state = self._load(kind) or {}
        previous = timedelta(seconds=float(state.get("delay_s") or 0))
        delay = min(BACKOFF_MAX, previous * 2) if previous else BACKOFF_START
        until = _utc(now) + delay
        self._save(
            kind,
            {"until": until.isoformat(), "delay_s": delay.total_seconds(), "error": str(error)[:300]},
            now,
        )
        return until

    def record_success(self, kind: str, now: datetime) -> None:
        if self._load(kind) is not None:
            self._save(kind, None, now)


_KEY_COLUMN = {
    "macro_series": None,
    "econ_calendar": None,
    "sector_performance": None,
}


def last_fetch(conn: sqlite3.Connection, kind: str, key: str | None) -> datetime | None:
    """Latest ``fetched_at`` of a kind (for one symbol when ``key`` is given)."""
    if kind not in BASE_INTERVALS:
        return None
    try:
        if key is None or kind in _KEY_COLUMN:
            row = conn.execute(f"SELECT MAX(fetched_at) FROM {kind}").fetchone()
        else:
            row = conn.execute(
                f"SELECT MAX(fetched_at) FROM {kind} WHERE symbol = ?", (key.upper(),)
            ).fetchone()
    except sqlite3.Error:
        return None
    return _parse_ts(row[0]) if row else None


def _atr(conn: sqlite3.Connection, ticker: str, period: int = 14) -> tuple[float | None, float | None]:
    """(last close, ATR) from the stored bars of the latest interval."""
    rows = conn.execute(
        "SELECT h, l, c FROM prices_ohlcv WHERE symbol = ? AND interval = "
        "(SELECT interval FROM prices_ohlcv WHERE symbol = ? ORDER BY ts DESC LIMIT 1) "
        "ORDER BY ts DESC LIMIT ?",
        (ticker, ticker, period + 1),
    ).fetchall()
    if len(rows) < 2:
        return (float(rows[0][2]) if rows else None), None
    bars = list(reversed([(float(h), float(lo), float(c)) for h, lo, c in rows]))
    ranges = [
        max(h - lo, abs(h - prev_c), abs(lo - prev_c))
        for (h, lo, _), (_, _, prev_c) in zip(bars[1:], bars[:-1], strict=True)
    ]
    atr = sum(ranges) / len(ranges)
    return bars[-1][2], (atr if atr > 0 else None)


def _levels(conn: sqlite3.Connection, ticker: str) -> tuple[bool, list[float]]:
    """(held, price levels that matter) from open trades and the ticker draft."""
    levels: list[float] = []
    held = False
    try:
        open_trades = conn.execute(
            "SELECT entry_price, stop_price, target_price FROM trades "
            "WHERE ticker = ? AND closed_ts IS NULL",
            (ticker,),
        ).fetchall()
    except sqlite3.Error:
        open_trades = []
    for entry, stop, target in open_trades:
        held = True
        levels += [float(v) for v in (entry, stop, target) if v is not None]
    row = conn.execute("SELECT state_json FROM ticker_state WHERE ticker = ?", (ticker,)).fetchone()
    if row and row[0]:
        try:
            draft = (json.loads(row[0]) or {}).get("draft") or {}
        except (TypeError, ValueError):
            draft = {}
        for key in ("entry", "stop", "take_profit"):
            value = draft.get(key)
            if isinstance(value, (int, float)) and value > 0:
                levels.append(float(value))
    return held, levels


def _held_in_snapshot(conn: sqlite3.Connection, ticker: str) -> bool:
    row = conn.execute(
        "SELECT positions_json FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1" # ricordami che sono gli snapshot rispetto ai suoi simili
    ).fetchone()
    if not row or not row[0]:
        return False
    try:
        positions = json.loads(row[0])
    except (TypeError, ValueError):
        return False
    return any(
        isinstance(p, dict) and str(p.get("symbol") or p.get("ticker") or "").upper() == ticker
        for p in positions
    )


def ticker_context(conn: sqlite3.Connection, ticker: str) -> tuple[bool, float | None]:
    """(held, distance in ATR from the nearest level; None when unknown)."""
    ticker = ticker.upper()
    try:
        held, levels = _levels(conn, ticker)
    except sqlite3.Error:
        held, levels = False, []
    try:
        held = held or _held_in_snapshot(conn, ticker)
    except sqlite3.Error:
        pass
    try:
        price, atr = _atr(conn, ticker)
    except sqlite3.Error:
        return held, None
    if price is None or atr is None or not levels:
        return held, None
    return held, min(abs(price - level) for level in levels) / atr


class AdaptiveScheduler:
    """Decides which extractions are due; remembers attempts so a failing
    item waits a full interval instead of being retried every minute."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        clock: Callable[[], datetime] | None = None,
        bar_interval: timedelta | None = None,
    ) -> None:
        self.conn = conn
        self.clock = clock or (lambda: datetime.now(UTC))
        self.bar_interval = bar_interval
        self.backoff = VendorBackoff(conn)
        self._attempts: dict[tuple[str, str | None], datetime] = self._load_attempts()
        self._dirty = False

    def _load_attempts(self) -> dict[tuple[str, str | None], datetime]:
        """Attempts saved by the refresh job, so every reader (job after a restart,
        status endpoint) sees when a ticker without data will be retried."""
        try:
            row = self.conn.execute(
                "SELECT value FROM system_state WHERE key = ?", (_ATTEMPTS_KEY,)
            ).fetchone()
            raw = json.loads(row[0]) if row and row[0] else {}
        except (sqlite3.Error, TypeError, ValueError):
            return {}
        out: dict[tuple[str, str | None], datetime] = {}
        for k, v in raw.items():
            kind, _, key = str(k).partition("|")
            ts = _parse_ts(v)
            if ts is not None:
                out[(kind, key or None)] = ts
        return out

    def flush(self, now: datetime | None = None) -> None:
        """Persist the attempts (once per refresh run, not per item).""" # qui fa attempts per cosa? vedo insert sul db, ma non vedo estrazione diretta dei dati, me lo mostreresti?
        if not self._dirty:
            return
        now = _utc(now or self.clock())
        horizon = now - timedelta(days=7) # perché qui days=7 è hardcodato?
        payload = {
            f"{kind}|{key or ''}": ts.isoformat()
            for (kind, key), ts in self._attempts.items()
            if ts >= horizon
        }
        try:
            self.conn.execute(
                "INSERT INTO system_state (key, value, updated_ts) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
                (_ATTEMPTS_KEY, json.dumps(payload), now.isoformat()),
            )
            self.conn.commit()
            self._dirty = False
        except sqlite3.Error:
            pass

    def interval(self, kind: str, key: str | None, now: datetime) -> timedelta:
        base = self.bar_interval if kind == "prices_ohlcv" and self.bar_interval else None
        if key is None or kind not in URGENT_KINDS:
            return interval_for(kind, now=now, base=base)
        held, distance = ticker_context(self.conn, key)
        return interval_for(kind, now=now, held=held, distance_atr=distance, base=base)

    def next_due(self, kind: str, key: str | None, now: datetime | None = None) -> datetime:
        now = _utc(now or self.clock())
        seen = [t for t in (last_fetch(self.conn, kind, key), self._attempts.get((kind, key))) if t]
        due = max(seen) + self.interval(kind, key, now) if seen else now
        paused = self.backoff.paused_until(kind, now)
        return max(due, paused) if paused else due

    def is_due(self, kind: str, key: str | None, now: datetime | None = None) -> bool:
        now = _utc(now or self.clock())
        return self.next_due(kind, key, now) <= now
    # mi è venuto in mente, i dati che si estraggono con questi estrattori adattivi, tengono conto dei dati gia presenti? nel senso, se parliamo di un estrazione di barre olhcv, l'estrattore imposta l'intervallo temporale che va dal momento in cui sta estraendo (quindi le ultime osservazioni) al momento dell'ultima estrazione? se non lo fa: perché? quando riceve i dati, fa deduplicazione con confronti sul db dei dati gia presenti?
    def mark_attempt(self, kind: str, key: str | None, now: datetime | None = None) -> None:
        self._attempts[(kind, key)] = _utc(now or self.clock())
        self._dirty = True

    def record_result(self, kind: str, error: BaseException | None, now: datetime | None = None) -> None:
        now = _utc(now or self.clock())
        if error is None:
            self.backoff.record_success(kind, now)
        elif is_rate_limited(error):
            self.backoff.record_failure(kind, error, now)

    def earliest_due(
        self,
        tickers: Iterable[str],
        ticker_kinds: Iterable[str],
        market_kinds: Iterable[str],
        now: datetime | None = None,
    ) -> datetime | None:
        now = _utc(now or self.clock())
        dues = [self.next_due(k, t, now) for t in tickers for k in ticker_kinds]
        dues += [self.next_due(k, None, now) for k in market_kinds]
        return min(dues) if dues else None
