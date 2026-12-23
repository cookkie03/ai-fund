"""The economic calendar feature: one contract for an event, and one calendar merged from every vendor.

How a data feature is built (ADR 0011): the contract is ours, each vendor has a small parser that
translates its answer into the contract (``data/providers/calendar_vendors.py``), and one function
merges the answers. The database, the alerts, the agents and the cockpit only see the contract.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from datetime import date, datetime

logger = logging.getLogger(__name__)

# Releases that vendors call by different names; the key is the name the alert keywords look for.
RELEASES: dict[str, re.Pattern[str]] = {
    "CPI": re.compile(r"\bCPI\b|consumer price index", re.IGNORECASE),
    "Jobs": re.compile(r"\bnon-?farm\b|employment situation|\bunemployment rate\b", re.IGNORECASE),
    "PPI": re.compile(r"\bPPI\b|producer price index", re.IGNORECASE),
    "PCE": re.compile(r"\bPCE\b|personal income and outlays", re.IGNORECASE),
    "GDP": re.compile(r"\bGDP\b|gross domestic product", re.IGNORECASE),
    "Retail Sales": re.compile(r"\bretail sales\b", re.IGNORECASE),
    "FOMC": re.compile(r"\bFOMC\b|\bfed interest rate decision\b", re.IGNORECASE),
}

# Vendors that only know when a release comes out: no forecast, no figures.
DATES_ONLY_SOURCES = ("openbb:fred", "bea", "federal_reserve")


@dataclass(frozen=True)
class EconomicEvent:
    """One event of the economic calendar, whoever the vendor is. A value the vendor does not give is None."""

    ts: datetime  # UTC
    title: str
    source: str
    country: str | None = None  # full English name, e.g. "United States"
    importance: str | None = None  # "low", "medium" or "high"
    actual: float | None = None
    forecast: float | None = None
    previous: float | None = None


def release_day(title: str, country: str | None, day: date) -> tuple[str, str, date] | None:
    """Which release comes out where and when, e.g. ("CPI", "united states", 13 January); None for other events."""
    for name, pattern in RELEASES.items():
        if pattern.search(title):
            return name, (country or "").lower(), day
    return None


def merge_events(events: list[EconomicEvent]) -> list[EconomicEvent]:
    """One calendar from several vendors, soonest first.

    The first vendor wins when two give the same title. An event with only a date is left out when
    another vendor describes the same release: "CPI" says less than "CPI (YoY)" with its forecast.
    """
    detailed = [event for event in events if event.source not in DATES_ONLY_SOURCES]
    covered = {release_day(e.title, e.country, e.ts.date()) for e in detailed} - {None}
    merged: dict[tuple[date, str, str], EconomicEvent] = {}
    for event in events:
        day = event.ts.date()
        if event.source in DATES_ONLY_SOURCES and release_day(event.title, event.country, day) in covered:
            continue
        merged.setdefault((day, (event.country or "").lower(), event.title.lower()), event)
    return sorted(merged.values(), key=lambda event: event.ts)
