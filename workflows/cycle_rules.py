"""Cycle rules shared by the cycle runner and its mixins: analyst roster, nudge limit and daily-budget exception."""

from __future__ import annotations


class DailyBudgetExceeded(RuntimeError):
    """The agent spent its daily LLM budget: no call is made until tomorrow."""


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
