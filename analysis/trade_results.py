"""How a closed trade went, calculated from its row: profit, multiple of the initial risk, duration."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from typing import Any


def trade_pnl(trade: Mapping[str, Any]) -> float | None:
    """Realized PnL of a closed trade (partials included); fallback for earlier rows."""
    if trade["realized_pnl"] is not None:
        return float(trade["realized_pnl"])
    if trade["exit_price"] is None:
        return None
    return (float(trade["exit_price"]) - float(trade["entry_price"])) * float(trade["qty"])


def trade_r_multiple(trade: Mapping[str, Any], pnl: float | None) -> float | None:
    """PnL divided by the initial risk: -1.0 is a full loss at the first stop."""
    stop = trade["initial_stop"] if "initial_stop" in trade.keys() else None
    if pnl is None or stop is None:
        return None
    risk = (float(trade["entry_price"]) - float(stop)) * float(trade["qty"])
    return pnl / risk if risk > 0 else None


def trade_days(trade: Mapping[str, Any]) -> float:
    """Days between entry and exit of a closed trade."""
    opened, closed = (datetime.fromisoformat(str(trade[key]).replace("Z", "+00:00")) for key in ("opened_ts", "closed_ts"))
    return (closed - opened).total_seconds() / 86400
