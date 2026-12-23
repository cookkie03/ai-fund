"""The one place where a vendor's time becomes UTC."""

from __future__ import annotations

from datetime import UTC, date, datetime, time
from typing import Any
from zoneinfo import ZoneInfo

NEW_YORK = ZoneInfo("America/New_York")

# Zone of the times a vendor hands over without saying it, by (vendor, OpenBB command). Add a line only after
# comparing a known event with its official time, or after reading it in the vendor's documentation.
VENDOR_ZONES: dict[tuple[str, str], ZoneInfo] = {
    # Right for US listings, the only ones we trade today (other exchanges: issue #84).
    ("yfinance", "equity.price.historical"): NEW_YORK,
    ("yfinance", "currency.price.historical"): NEW_YORK,
    # The field is called "gmt", but CPI is at 08:30 there: 08:30 is New York time.
    ("nasdaq", "economy.calendar"): NEW_YORK,
    # https://site.financialmodelingprep.com/faqs: "The Economic Calendar API returns the data in UTC time."
    ("fmp", "economy.calendar"): ZoneInfo("UTC"),
}


def to_utc(value: Any, vendor: str, route: str, intraday: bool = False) -> Any:
    """A vendor's date or time in UTC; any other value comes back unchanged.

    A day without a time stays that day, at 00:00 UTC. A time without a zone uses ``VENDOR_ZONES``; when the vendor
    is not there it stays without a zone, and ``as_utc`` refuses it where it is used. With ``intraday`` midnight
    is a real time: ``to_utc(datetime(2026, 7, 1, 9, 30), "yfinance", "equity.price.historical")`` is 13:30 UTC.
    """
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, date) and not isinstance(value, datetime):
        return datetime.combine(value, time.min, tzinfo=UTC)
    if not isinstance(value, datetime):
        return value
    if value.utcoffset() is not None:
        return value.astimezone(UTC)
    if value.time() == time.min and not intraday:
        return value.replace(tzinfo=UTC)
    zone = VENDOR_ZONES.get((vendor, route))
    return value if zone is None else value.replace(tzinfo=zone).astimezone(UTC)


def as_utc(value: Any) -> datetime:
    """A date or a time in UTC; a time without a zone is an error, because guessing it moves every alert by hours."""
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, date) and not isinstance(value, datetime):
        return datetime.combine(value, time.min, tzinfo=UTC)
    if not isinstance(value, datetime):
        raise TypeError("Vendor dates must be date or datetime values")
    if value.utcoffset() is not None:
        return value.astimezone(UTC)
    if value.time() == time.min:
        return value.replace(tzinfo=UTC)
    raise ValueError(f"Time without a zone: {value}. Declare the vendor in data/vendor_times.py")
