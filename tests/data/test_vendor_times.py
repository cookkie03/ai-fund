"""Every vendor time becomes UTC in one place, and a time nobody declared is refused (#168)."""

from datetime import UTC, date, datetime

import pytest

from data.vendor_times import as_utc, to_utc
from scheduling.tasks import market_day


@pytest.mark.parametrize(
    ("vendor", "route", "value", "expected"),
    [
        ("yfinance", "equity.price.historical", datetime(2026, 1, 5, 9, 30), datetime(2026, 1, 5, 14, 30, tzinfo=UTC)),
        ("yfinance", "equity.price.historical", datetime(2026, 7, 1, 9, 30), datetime(2026, 7, 1, 13, 30, tzinfo=UTC)),
        ("fmp", "economy.calendar", datetime(2026, 7, 1, 12, 30), datetime(2026, 7, 1, 12, 30, tzinfo=UTC)),
        ("anyone", "news.company", datetime.fromisoformat("2026-07-01T09:30:00-04:00"), datetime(2026, 7, 1, 13, 30, tzinfo=UTC)),
        ("anyone", "equity.price.historical", date(2026, 7, 1), datetime(2026, 7, 1, tzinfo=UTC)),
        ("anyone", "equity.price.historical", datetime(2026, 7, 1), datetime(2026, 7, 1, tzinfo=UTC)),
    ],
)
def test_vendor_times_become_utc(vendor, route, value, expected):
    assert to_utc(value, vendor, route) == expected


def test_midnight_is_a_time_for_intraday_bars():
    midnight = datetime(2026, 7, 1)
    assert to_utc(midnight, "yfinance", "currency.price.historical", intraday=True) == datetime(2026, 7, 1, 4, tzinfo=UTC)


def test_a_time_of_an_undeclared_vendor_is_refused_not_guessed():
    value = to_utc(datetime(2026, 7, 1, 9, 30), "newcomer", "economy.calendar")
    with pytest.raises(ValueError, match="without a zone"):
        as_utc(value)


def test_the_market_day_in_the_evening_is_still_today():
    assert market_day(datetime(2026, 12, 24, 2, tzinfo=UTC)) == date(2026, 12, 23)
