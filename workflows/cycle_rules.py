"""Cycle rules shared by the cycle runner and its mixins: analyst roster, nudge limit, daily-budget exception and cent rounding."""

from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal
from typing import Any


class DailyBudgetExceeded(RuntimeError):
    """The agent spent its daily LLM budget: no call is made until tomorrow."""


def round_to_cents(value: Any) -> Decimal:
    """Stored drafts may predate cent rounding: brokers reject sub-penny prices."""
    return Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


# Market is part of the desk (canvas: Analyst Research = Market + Sentiment): it answers when
# the ticker agent or the PM writes to it in a ticker cycle.
ANALYST_AGENTS = (
    "market_analyst",
    "sentiment_analyst",
    "technical_analyst",
    "fundamental_analyst",
    "risk_analyst",
)


MAX_COORDINATOR_NUDGES = 2
