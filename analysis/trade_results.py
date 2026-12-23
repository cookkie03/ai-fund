"""How a closed trade went, calculated from its row: profit, multiple of the initial risk, duration."""

from __future__ import annotations

import json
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


def has_result(pnl: float | None, result: str | None) -> bool:
    """True when the profit matches "win" or "loss"; None accepts all. An unknown profit is neither."""
    if result is None:
        return True
    return pnl is not None and (pnl > 0 if result == "win" else pnl < 0)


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


def trade_facts(trade: Mapping[str, Any]) -> dict[str, Any]:
    """The result of a closed trade as shown to the agents; what is not known says "unknown"."""
    pnl = trade_pnl(trade)
    # A placeholder stop (the real one was unreadable at entry) says nothing about the risk taken.
    real_stop = all(event.get("stop_source") != "fallback" for event in json.loads(trade["events_json"]))
    multiple = trade_r_multiple(trade, pnl) if real_stop else None
    return {
        "entry_price": trade["entry_price"],
        "exit_price": trade["exit_price"] if trade["exit_price"] is not None else "unknown",
        "exit_reason": trade["exit_reason"],
        "pnl": round(pnl, 2) if pnl is not None else "unknown",
        "multiple_of_initial_risk": round(multiple, 2) if multiple is not None else "unknown",
        "days": round(trade_days(trade), 1),
    }
