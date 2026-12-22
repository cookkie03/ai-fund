"""Reads the next earnings date of a ticker for the Risk Gate's earnings embargo."""

from __future__ import annotations

import logging
from datetime import date
from typing import Any

from execution.risk_gate import RiskGateLimits

logger = logging.getLogger(__name__)


def earnings_fields(market_data: Any, ticker: str | None, today: date, limits: RiskGateLimits) -> dict[str, Any]:
    """The earnings fields of a RiskGateContext; empty when the embargo is off or no ticker is given.

    Three cases that must not be confused:
      - a date is known           -> {"next_earnings_date": date}
      - the lookup failed         -> {"earnings_date_unreadable": True}, and the Risk Gate blocks the buy
      - it worked, no date exists -> {} and a warning: the buy is allowed (an ETF has no earnings)
    """
    if limits.earnings_blackout_trading_days <= 0 or not ticker:
        return {}
    try:
        rows = list(market_data.earnings_dates(ticker))
        dates = [date.fromisoformat(str(row["date"])[:10]) for row in rows]
    except Exception:
        logger.exception("Earnings date of %s unreadable: the embargo blocks new buys", ticker)
        return {"earnings_date_unreadable": True}
    upcoming = [day for day in dates if day >= today]
    if upcoming:
        return {"next_earnings_date": min(upcoming)}
    if any(row.get("stale") for row in rows):
        logger.error("Earnings dates of %s could not be refreshed: the embargo blocks new buys", ticker)
        return {"earnings_date_unreadable": True}
    logger.warning("No earnings date known for %s: the embargo does not block a buy", ticker)
    return {}
