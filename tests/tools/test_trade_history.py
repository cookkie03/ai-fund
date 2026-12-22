"""Past trades for the agents: lessons in the opening message of a cycle, and the search_trades tool."""

from __future__ import annotations

import re
from datetime import UTC, datetime

import pytest

from agents.backend import ToolCall
from bootstrap import build_test_office
from scheduling.tasks import ScheduledTask, TaskSource
from storage.office_db import OfficeDB

NOW = datetime(2026, 7, 1, 12, 0, tzinfo=UTC)


def add_trade(db, ticker, day, exit_price, reason, quality=None, lesson=None) -> int:
    """A trade of 10 shares opened at 100 with the stop at 90, closed on `day` of June (None: still open)."""
    order = db.insert_order(ticker, "buy", {}, "h", "auto", f"{ticker}-{day}", "filled", created_ts="2026-05-01T10:00:00Z")
    trade = db.insert_trade(ticker, order, 100.0, 10.0, opened_ts="2026-05-01T10:00:00Z", initial_stop=90.0)
    if day is not None:
        db.close_trade(trade, exit_price, reason, f"2026-06-{day:02d}T10:00:00Z")
    if quality:
        db.insert_trade_review(trade, f"ticker:{ticker}", quality, "Why", lesson, {"known_until": "2026-05-01T10:00:00Z"})
    return trade


@pytest.fixture
def office(tmp_path):
    with OfficeDB(tmp_path / "office.db") as db:
        add_trade(db, "AAPL", 1, 110.0, "tp", "good", "Lesson one")
        add_trade(db, "AAPL", 2, 90.0, "sl", "good", "Lesson two")
        add_trade(db, "AAPL", 3, 105.0, "pm_sell", "poor", "Lesson three")
        add_trade(db, "AAPL", 4, 115.0, "tp", "mixed", "Lesson four")
        add_trade(db, "AAPL", 5, None, "reconciled_unknown", "not_assessable", None)
        add_trade(db, "MSFT", 6, 95.0, "sl")
        add_trade(db, "MSFT", None, None, None)
        yield build_test_office(db=db, clock=lambda: NOW)


def opening(office, ticker) -> str:
    task = ScheduledTask(agent="portfolio_manager", chat=ticker, when=NOW, source=TaskSource.AGENT, reason="Review")
    return office._build_pm_opening_prompt(task, ticker)


def search(office, agent="portfolio_manager", **args):
    tool = next(tool for tool in office.get_env().tools_for(agent) if tool.name == "search_trades")
    return tool.execute(ToolCall(id="s", name="search_trades", args=args))


def test_a_cycle_opens_with_the_last_three_lessons_on_its_ticker(office):
    text = opening(office, "AAPL")
    assert "2026-06-04, exit tp, +1.50 times the initial risk, decision mixed: Lesson four" in text
    assert text.index("Lesson four") < text.index("Lesson three") < text.index("Lesson two")
    assert "Lesson one" not in text
    assert "one trade is not a rule" in text
    assert "Lessons" not in opening(office, "MSFT")


def test_only_the_latest_version_is_shown_and_lucas_review_keeps_his_name(office):
    office.db.insert_trade_review(4, "ticker:AAPL", "good", "Second look", "Lesson four, corrected", {})
    office.db.insert_trade_review(4, "luca", "poor", "The size was too large", None, {})
    text = opening(office, "AAPL")
    assert "decision good: Lesson four, corrected" in text
    assert "decision mixed" not in text
    assert re.search(r"Luca's opinion \(\d{4}-\d\d-\d\d\), decision poor: \"The size was too large\"", text)


def test_lucas_lesson_is_signed_also_when_the_agent_has_not_reviewed_the_trade(office):
    office.db.connection.execute("DELETE FROM trade_reviews WHERE trade_id = 4")
    office.db.insert_trade_review(4, "luca", "good", "Why", "First idea", {}, "2026-06-05T10:00:00Z")
    office.db.insert_trade_review(4, "luca", "poor", "Why", 'Halve the "size"', {}, "2026-06-06T10:00:00Z")
    text = opening(office, "AAPL")
    assert 'no lesson from the ticker agent\n  Luca\'s opinion (2026-06-06), decision poor: "Halve the \\"size\\""' in text
    assert "First idea" not in text
    detail = search(office, trade_id=4)["trades"][0]
    assert (detail["lesson"], detail["reviews"]) == (None, [])
    assert detail["luca_opinion"] == 'Luca\'s opinion (2026-06-06), decision poor: "Halve the \\"size\\""'


@pytest.mark.parametrize(("filters", "expected"), [
    ({}, [6, 5, 4, 3, 2, 1]),
    ({"ticker": "aapl", "result": "loss"}, [2]),
    ({"ticker": "AAPL", "result": "win", "exit_reason": "tp"}, [4, 1]),
    ({"closed_from": "2026-06-03", "closed_to": "2026-06-05"}, [5, 4, 3]),
    ({"ticker": "NVDA"}, []),
])
def test_search_filters_closed_trades(office, filters, expected):
    assert [trade["trade_id"] for trade in search(office, **filters)["trades"]] == expected


def test_search_returns_short_rows_and_the_detail_of_one_trade(office):
    row = search(office, ticker="AAPL", exit_reason="sl")["trades"][0]
    assert (row["pnl"], row["multiple_of_initial_risk"], row["lesson"]) == (-100.0, -1.0, "Lesson two")
    assert "reasoning" not in row
    unreviewed = search(office, ticker="MSFT")["trades"][0]
    assert (unreviewed["decision_quality"], unreviewed["lesson"]) == ("to be reviewed", None)

    detail = search(office, trade_id=2)["trades"][0]
    assert detail["reviews"][0]["reasoning"] == "Why"
    assert detail["agent_reason"] == "not recorded"
    unknown = search(office, trade_id=5)["trades"][0]
    assert (unknown["pnl"], unknown["exit_price"]) == ("unknown", "unknown")


def test_search_returns_at_most_twenty_rows_and_says_so(office):
    for day in range(1, 26):
        add_trade(office.db, "NVDA", day, 101.0, "tp")
    found = search(office, ticker="NVDA")
    assert (len(found["trades"]), found["found"]) == (20, 25)


def test_who_can_search_and_that_nobody_writes_lessons_by_hand(office):
    env = office.get_env()
    offered = {agent: {tool.name for tool in env.tools_for(agent)} for agent in ("ticker:AAPL", "portfolio_manager", "risk_analyst")}
    assert "search_trades" in offered["ticker:AAPL"] & offered["portfolio_manager"]
    assert "search_trades" not in offered["risk_analyst"]
    assert not any("write_lesson" in names for names in offered.values())
