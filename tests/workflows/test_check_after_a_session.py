"""The next check of a ticker leaves an open session in between: a new buy can be filled before it ends."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from bootstrap import build_test_office
from scheduling.tasks import next_session_day
from storage.office_db import OfficeDB
from tests.execution.test_repeated_sells import BUY, CTX
from workflows.cycle import CycleRunner

THURSDAY_EVENING = datetime(2026, 1, 8, 22, tzinfo=UTC)  # 17:00 in New York
WEEKDAYS = SimpleNamespace(is_trading_day=lambda day: day.weekday() < 5)


@pytest.mark.parametrize(
    ("now", "expected"),
    [
        ("2026-01-08T15:00:00+00:00", "2026-01-08"),  # Thursday, market open
        ("2026-01-08T20:59:00+00:00", "2026-01-08"),
        ("2026-01-08T21:00:00+00:00", "2026-01-09"),  # 16:00 in New York, winter
        ("2026-07-09T20:00:00+00:00", "2026-07-10"),  # 16:00 in New York, summer
        ("2026-01-09T00:05:00+00:00", "2026-01-09"),  # a check delivered at midnight UTC
        ("2026-01-09T22:00:00+00:00", "2026-01-12"),  # Friday evening
        ("2026-01-10T12:00:00+00:00", "2026-01-12"),  # Saturday
    ],
)
def test_next_session_day(now, expected):
    assert next_session_day(datetime.fromisoformat(now), WEEKDAYS).isoformat() == expected


def test_next_session_day_skips_a_holiday():
    calendar = SimpleNamespace(is_trading_day=lambda day: day.weekday() < 5 and day.day != 9)
    assert next_session_day(THURSDAY_EVENING, calendar).isoformat() == "2026-01-12"


def _office(tmp_path, now):
    db = OfficeDB(tmp_path / "office.db")
    return db, build_test_office(db=db, clock=lambda: now)


def _tool(env, name: str):
    tools = env.tools_for("portfolio_manager")
    return next(tool.fn for tool in tools if tool.name == name)


@pytest.mark.parametrize("chosen_by", ["nobody", "thesis", "portfolio_manager"])
def test_a_buy_of_the_evening_lives_through_the_next_session(tmp_path, chosen_by):
    db, office = _office(tmp_path, THURSDAY_EVENING)
    bought = office.order_flow.process_accepted_order("AAPL", "BUY", BUY, CTX)
    db.connection.execute("UPDATE orders SET created_ts = '2026-01-08T22:00:00Z'")
    if chosen_by == "thesis":
        db.set_ticker_state("AAPL", {"thesis": {"next_check_date": "2026-01-09"}})
    if chosen_by == "portfolio_manager":
        _tool(office.get_env(), "schedule_next_check")(ticker="AAPL", when="2026-01-09T00:00:00Z", note="look again")
    CycleRunner(
        db=db, backend=office.backend, env=office.get_env(), order_flow=office.order_flow, clock=office.clock,
        settings=office.settings, registry=None, ticker="AAPL", cycle_id=0,
    )._ensure_future_scheduled_task()

    office.order_flow.cancel_unfilled_buys("2026-01-09T21:30:00Z")
    assert db.get_order(bought.order_id)["status"] == "submitted"

    office.order_flow.cancel_unfilled_buys("2026-01-12T00:00:00Z")
    assert db.get_order(bought.order_id)["status"] == "cancelled"
