"""One parser per vendor of the economic calendar: from the vendor's answer to ``EconomicEvent``.

To add a vendor: write its parser here and add one line to ``CALENDAR_VENDORS``.
The BLS calendar is missing on purpose: its site forbids automated programs.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from functools import partial
from typing import Any

import httpx

from data.economic_calendar import EconomicEvent, merge_events
from data.openbb_gateway import OpenBBGateway, OpenBBGatewayError
from data.providers.openbb_records import to_float
from data.vendor_times import NEW_YORK, as_utc

logger = logging.getLogger(__name__)

US = "United States"
BEA_URL = "https://apps.bea.gov/API/signup/release_dates.json"
FED_URL = "https://www.federalreserve.gov/json/calendar.json"

# Official calendars are one small request for the whole year; Nasdaq needs one request per day and blocks bursts.
OFFICIAL_DAYS_AHEAD = 45

# Release number on FRED -> our title. Only what BEA and the Federal Reserve do not publish themselves.
FRED_RELEASES = {10: "CPI", 50: "Nonfarm Payrolls and Unemployment Rate", 46: "PPI", 9: "Retail Sales"}
BEA_RELEASES = {
    "Gross Domestic Product": "GDP",
    "Personal Income and Outlays": "PCE (Personal Income and Outlays)",
    "U.S. International Trade in Goods and Services": "Trade Balance",
}

# What a vendor that is down, or that changed its format, can raise.
VENDOR_ERRORS = (OpenBBGatewayError, httpx.HTTPError, KeyError, TypeError, ValueError, AttributeError)

Parser = Callable[[OpenBBGateway, date, date], list[EconomicEvent]]


def _country_name(value: Any) -> str | None:
    """Country in one spelling: vendors write "United States", "united_states" or "US"."""
    name = str(value or "").replace("_", " ").strip()
    if name.upper() in ("US", "USA"):
        return US
    return name.title() if name.islower() else name or None


def _day_before(ts: datetime) -> datetime:
    """The same New York clock time one day earlier, also across a clock change; a day without a time stays one."""
    if (ts.hour, ts.minute) == (0, 0):
        return ts - timedelta(days=1)
    return (ts.astimezone(NEW_YORK) - timedelta(days=1)).astimezone(UTC)


def from_nasdaq(gateway: OpenBBGateway, start: date, end: date) -> list[EconomicEvent]:
    """Nasdaq through OpenBB, with the day put right (the zone is in ``data/vendor_times.py``).

    The day it gives is the one after the release. Checked on
    2026-12-23 against BEA (GDP, PCE) and the Dallas Fed (two surveys): all four were one day late.
    """
    day = timedelta(days=1)
    events = from_openbb("nasdaq", gateway, start + day, end + day)
    return [replace(event, ts=_day_before(event.ts)) for event in events]


def from_openbb(vendor: str, gateway: OpenBBGateway, start: date, end: date) -> list[EconomicEvent]:
    """FMP and Trading Economics: OpenBB already gives them the same fields. Nasdaq needs one more step."""
    records = gateway.run("economy.calendar", vendor, start_date=start.isoformat(), end_date=end.isoformat())
    events = []
    for record in records:
        if not record.get("event") or not record.get("date"):
            continue
        importance = str(record.get("importance") or "").lower()
        events.append(EconomicEvent(
            ts=as_utc(record["date"]),
            title=str(record["event"]).strip(),
            source=f"openbb:{vendor}",
            country=_country_name(record.get("country")),
            importance=importance if importance in ("low", "medium", "high") else None,
            actual=to_float(record.get("actual")),
            forecast=to_float(record.get("forecast") or record.get("consensus")),
            previous=to_float(record.get("previous")),
        ))
    return events


def from_fred(gateway: OpenBBGateway, start: date, end: date) -> list[EconomicEvent]:
    """Dates of the main releases, one request each: the whole FRED calendar takes minutes."""
    end = max(end, start + timedelta(days=OFFICIAL_DAYS_AHEAD))
    events = []
    errors = []
    for release_id, title in FRED_RELEASES.items():
        try:
            records = gateway.run(
                "economy.calendar", "fred",
                start_date=start.isoformat(), end_date=end.isoformat(), release_id=release_id,
            )
        except OpenBBGatewayError as exc:
            if "returned no data" in str(exc):  # OpenBB raises also when no date is planned yet
                continue
            errors.append(f"{title}: {exc}")
            continue
        events += [EconomicEvent(as_utc(r["date"]), title, "openbb:fred", US) for r in records if r.get("date")]
    if len(errors) == len(FRED_RELEASES):
        raise OpenBBGatewayError("; ".join(errors))
    if errors:
        logger.warning("FRED calendar incomplete: %s", "; ".join(errors))
    return events


def from_bea(gateway: OpenBBGateway, start: date, end: date) -> list[EconomicEvent]:
    """Official dates of GDP, PCE and trade balance, from the Bureau of Economic Analysis."""
    end = max(end, start + timedelta(days=OFFICIAL_DAYS_AHEAD))
    releases = _download_json(BEA_URL)
    events = []
    for name, title in BEA_RELEASES.items():
        for text in releases[name]["release_dates"]:
            ts = datetime.fromisoformat(text).astimezone(UTC)
            if start <= ts.date() <= end:
                events.append(EconomicEvent(ts, title, "bea", US))
    return events


def from_federal_reserve(gateway: OpenBBGateway, start: date, end: date) -> list[EconomicEvent]:
    """Official times of the FOMC decisions, press conferences and minutes."""
    end = max(end, start + timedelta(days=OFFICIAL_DAYS_AHEAD))
    events = []
    for item in _download_json(FED_URL)["events"]:
        if item.get("type") != "FOMC":
            continue
        # {"month": "2026-12", "days": "9", "time": "2:00 p.m."}, in New York time
        clock = item["time"].replace(".", "").upper()
        local = datetime.strptime(f"{item['month']}-{item['days']} {clock}", "%Y-%m-%d %I:%M %p")
        ts = local.replace(tzinfo=NEW_YORK).astimezone(UTC)
        if start <= ts.date() <= end:
            events.append(EconomicEvent(ts, item["title"].strip(), "federal_reserve", US))
    return events


def _download_json(url: str) -> Any:
    response = httpx.get(url, timeout=20.0)
    response.raise_for_status()
    return json.loads(response.content.decode("utf-8-sig"))  # the Fed file starts with a byte order mark


CALENDAR_VENDORS: dict[str, Parser] = {
    "nasdaq": from_nasdaq,
    "fmp": partial(from_openbb, "fmp"),
    "tradingeconomics": partial(from_openbb, "tradingeconomics"),
    "fred": from_fred,
    "bea": from_bea,
    "federal_reserve": from_federal_reserve,
}


def fetch_economic_calendar(
    vendors: list[str], gateway: OpenBBGateway, start: date, end: date
) -> list[EconomicEvent]:
    """Ask every vendor and merge the answers. A vendor that fails is logged; no event and a failure is an error."""
    events: list[EconomicEvent] = []
    errors: list[str] = []
    for vendor in vendors:
        parser = CALENDAR_VENDORS.get(vendor)
        if parser is None:
            errors.append(f"{vendor}: unknown calendar vendor, choose among {', '.join(CALENDAR_VENDORS)}")
            logger.warning("Economic calendar: %s", errors[-1])
            continue
        try:
            events += parser(gateway, start, end)
        except VENDOR_ERRORS as exc:
            errors.append(f"{vendor}: {type(exc).__name__} {exc}")
            logger.warning("Economic calendar vendor skipped, %s", errors[-1])
    if errors and not events:
        raise RuntimeError("Economic calendar unavailable: " + "; ".join(errors))
    return merge_events(events)
