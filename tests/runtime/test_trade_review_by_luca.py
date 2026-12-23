"""Luca's optional review of a closed trade: kept apart from the agent's, versioned, and never in its way."""

from bootstrap import build_test_office
from runtime.commands import ReviewTrade
from runtime.core import Runtime
from storage.office_db import OfficeDB

OPENED = "2099-05-01T10:00:00Z"  # after migration 018: the agent's review is expected
CLOSED = "2099-05-07T10:00:00Z"


def _runtime(tmp_path, closed: str | None = CLOSED) -> Runtime:
    """An office with one trade on NVDA, bought from a proposal and closed at its stop."""
    db = OfficeDB(tmp_path / "office.db")
    proposal = db.connection.execute(
        "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, decision_reason) "
        "VALUES ('NVDA', 'ticker:NVDA', 'accepted', 'buy', 0.7, ?, 'Trend', 'Small size')", (OPENED,)
    ).lastrowid
    db.connection.execute(
        "INSERT INTO orders (id, ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, "
        "created_ts, proposal_id) VALUES (1, 'NVDA', 'buy', '{}', 'h', 'approved', 'c1', 'filled', ?, ?)", (OPENED, proposal)
    )
    db.connection.execute(
        "INSERT INTO trades (id, ticker, entry_order_id, entry_price, exit_price, qty, exit_reason, opened_ts, "
        "closed_ts, realized_pnl, initial_stop, events_json) "
        "VALUES (1, 'NVDA', 1, 100, 95, 10, 'sl', ?, ?, -50, 95, '[]')", (OPENED, closed)
    )
    db.connection.commit()
    return Runtime(office=build_test_office(db=db))


def _review(quality: str = "good", reasoning: str = "The levels were right", lesson: str | None = None) -> ReviewTrade:
    return ReviewTrade(trade_id=1, decision_quality=quality, reasoning=reasoning, lesson=lesson)


def test_a_review_by_luca_leaves_the_agents_untouched_and_still_due(tmp_path):
    rt = _runtime(tmp_path)
    db = rt.office.db

    assert rt.execute(_review(), actor="cockpit", command_id="r1").ok

    assert [trade["id"] for trade in db.trades_to_review()] == [1]
    db.insert_trade_review(1, "ticker:NVDA", "poor", "Too early", "Wait for earnings", {})
    assert [(r["author"], r["decision_quality"]) for r in db.latest_trade_reviews(1)] == [("ticker:NVDA", "poor"), ("luca", "good")]


def test_a_correction_is_a_new_version_and_the_first_stays_readable(tmp_path, auth_client):
    rt = _runtime(tmp_path)
    rt.execute(_review("good"), actor="cockpit", command_id="r1")
    rt.execute(_review("poor", "The size was too large", "Halve the size"), actor="cockpit", command_id="r2")

    detail = auth_client(rt).get("/v1/read/trade_reviews", params={"trade_id": 1}).json()

    assert [(r["author"], r["version"], r["decision_quality"]) for r in detail["reviews"]] == [("luca", 2, "poor"), ("luca", 1, "good")]


def test_the_detail_has_the_facts_and_both_reasons_of_the_entry(tmp_path):
    detail = _runtime(tmp_path).read.trade_reviews(1)
    assert (detail["pnl"], detail["multiple_of_initial_risk"], detail["days"], detail["exit_reason"]) == (-50.0, -1.0, 6.0, "sl")
    assert (detail["agent_reason"], detail["portfolio_manager_reason"]) == ("Trend", "Small size")
    assert detail["reviews"] == []


def test_the_agents_review_is_expected_only_for_trades_closed_after_reviews_exist(tmp_path):
    (tmp_path / "new").mkdir()
    (tmp_path / "old").mkdir()
    assert _runtime(tmp_path / "new").read.trade_reviews(1)["agent_review_expected"] is True
    assert _runtime(tmp_path / "old", closed="2020-05-07T10:00:00Z").read.trade_reviews(1)["agent_review_expected"] is False


def test_only_a_closed_trade_can_be_reviewed_and_only_from_the_cockpit(tmp_path):
    rt = _runtime(tmp_path)
    assert not rt.execute(_review(), actor="cli", command_id="r1").ok
    assert not rt.execute(ReviewTrade(trade_id=9, decision_quality="good", reasoning="Why"), actor="cockpit", command_id="r2").ok
    rt.office.db.connection.execute("UPDATE trades SET closed_ts = NULL")
    assert not rt.execute(_review(), actor="cockpit", command_id="r3").ok
    assert rt.office.db.latest_trade_reviews(1) == []


def test_an_open_or_unknown_trade_has_no_review_page(tmp_path, auth_client):
    client = auth_client(_runtime(tmp_path, closed=None))
    assert client.get("/v1/read/trade_reviews", params={"trade_id": 1}).status_code == 404


def test_closed_trades_are_filtered_and_counted_beyond_the_rows_returned(tmp_path, auth_client):
    rt = _runtime(tmp_path)
    for trade_id, ticker, price, reason, day in ((2, "AAPL", 110, "tp", 10), (3, "NVDA", 120, "tp", 12), (4, "NVDA", None, "reconciled_unknown", 14)):
        rt.office.db.connection.execute(
            "INSERT INTO trades (id, ticker, entry_order_id, entry_price, exit_price, qty, exit_reason, opened_ts, closed_ts, "
            "events_json) VALUES (?, ?, 1, 100, ?, 1, ?, ?, ?, '[]')", (trade_id, ticker, price, reason, OPENED, f"2099-05-{day}T10:00:00Z")
        )
    rt.office.db.connection.commit()
    client = auth_client(rt)

    def found(**filters):
        page = client.get("/v1/read/closed_trades", params=filters).json()
        return page["found"], [trade["id"] for trade in page["trades"]]

    assert found() == (4, [4, 3, 2, 1])
    assert found(limit=1) == (4, [4])
    assert found(ticker="nvda", result="win") == (1, [3])
    assert found(result="loss") == (1, [1])
    assert found(exit_reason="tp", closed_to="2099-05-11") == (1, [2])
    assert found(closed_from="2099-05-12") == (2, [4, 3])
    assert client.get("/v1/read/closed_trades", params={"result": "maybe"}).status_code == 422
