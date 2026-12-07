"""Shared watchlist mutations used by runtime commands and agent tools.

Both paths write the row and append the domain event in the same transaction, so
the cockpit sees the same actor and reason whichever side changed the list.
"""

from __future__ import annotations

from typing import Any


def _clean_ticker(ticker: str) -> str:
    symbol = (ticker or "").strip().upper()
    if not symbol:
        raise ValueError("Ticker is required")
    return symbol


def _open_position(db: Any, ticker: str) -> bool:
    row = db.connection.execute(
        "SELECT 1 FROM trades WHERE UPPER(ticker) = UPPER(?) AND closed_ts IS NULL LIMIT 1",
        (ticker,),
    ).fetchone()
    return row is not None


def add_to_watchlist(
    db: Any,
    event_log: Any,
    ticker: str,
    reason: str,
    actor: str,
    added_ts: str | None = None,
) -> str:
    """Add one ticker with a required reason and emit ``watchlist.added``."""
    symbol = _clean_ticker(ticker)
    reason = (reason or "").strip()
    if not reason:
        raise ValueError("Reason is required when adding to the watchlist")

    with db.transaction():
        db.add_watchlist(symbol, note=reason, added_ts=added_ts, added_by=actor)
        if event_log is not None:
            event_log.append(
                type="watchlist.added",
                subject=f"ticker:{symbol}",
                payload={
                    "action": "add",
                    "ticker": symbol,
                    "reason": reason,
                    "note": reason,
                },
                actor=actor,
            )
    return symbol


def remove_from_watchlist(
    db: Any,
    event_log: Any,
    ticker: str,
    reason: str,
    actor: str,
) -> bool:
    """Remove one ticker, refusing held names, and emit ``watchlist.removed``."""
    symbol = _clean_ticker(ticker)
    reason = (reason or "").strip()

    with db.transaction():
        if _open_position(db, symbol):
            raise ValueError(f"Cannot remove {symbol}: an open position is held")
        removed = db.remove_watchlist(symbol)
        if removed and event_log is not None:
            event_log.append(
                type="watchlist.removed",
                subject=f"ticker:{symbol}",
                payload={
                    "action": "remove",
                    "ticker": symbol,
                    "reason": reason,
                    "note": reason,
                },
                actor=actor,
            )
    return removed
