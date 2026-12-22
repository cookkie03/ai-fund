"""Trade reviews: one per closed trade, the decision judged before the result is shown."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest

from agents.backend import ToolCall
from agents.fake_backend import ScriptedBackend, StepResult
from bootstrap import build_test_office
from storage.office_db import OfficeDB

ENTRY = "2026-06-01T10:00:00Z"
NOW = datetime(2026, 6, 8, 15, 0, tzinfo=UTC)
TICKER = "ticker:AAPL"


def verdict(quality="good", reasoning="Levels matched the data of the day") -> StepResult:
    args = {"decision_quality": quality, "reasoning": reasoning}
    return StepResult(tool_calls=[ToolCall(id="v", name="judge_decision", args=args)])


def lesson(text="Wait for the competitor's results") -> StepResult:
    return StepResult(tool_calls=[ToolCall(id="l", name="record_lesson", args={"lesson": text})])


@pytest.fixture
def db(tmp_path):
    """An AAPL trade opened at 150 from a proposal, with something known before and something learned after."""
    with OfficeDB(tmp_path / "office.db") as db:
        db.connection.execute("UPDATE schema_version SET applied_at = '2026-05-01T00:00:00Z'")
        db.register_agent(TICKER, "ticker_agent")
        cycle = db.open_cycle("AAPL", opened_ts="2026-06-01T09:00:00Z")
        db.close_cycle(cycle, outcome="accepted", closed_ts=ENTRY)
        proposal = db.connection.execute(
            "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, "
            "decision_reason, cycle_id) VALUES ('AAPL', ?, 'accepted', 'buy', 0.8, ?, 'KNOWN trend', 'KNOWN approval', ?)",
            (TICKER, ENTRY, cycle),
        ).lastrowid
        db.write_dossier_section("AAPL", "thesis", {"pro": ["KNOWN margins"]}, TICKER, "2026-06-01T09:30:00Z")
        db.write_dossier_section("AAPL", "thesis", {"pro": ["LATER margins"]}, TICKER, "2026-06-03T09:30:00Z")
        chat = db.create_chat(TICKER, "AAPL")
        db.append_message(chat, "risk_analyst", "KNOWN risk", cycle_id=cycle, ts="2026-06-01T09:40:00Z")
        db.append_message(chat, "risk_analyst", "LATER risk", cycle_id=cycle, ts="2026-06-01T10:00:01Z")
        # Published before the entry: only the first had also been collected by then.
        for title, collected in (("KNOWN headline", "2026-06-01T08:00:00Z"), ("LATER headline", "2026-06-02T08:00:00Z")):
            db.insert_news(title, None, None, f"https://x.test/{title}", None, "t", "t",
                           "2026-06-01T07:00:00Z", tickers=["AAPL"], fetched_ts=collected)
        order = db.insert_order(
            "AAPL", "buy", {"entry": "150", "stop": "140", "take_profit": "170", "quantity": "10"}, "h", "auto",
            "cid-1", "filled", created_ts=ENTRY, proposal_id=proposal,
        )
        db.insert_trade("AAPL", order, 150.0, 10.0, opened_ts="2026-06-01T10:05:00Z", initial_stop=140.0)
        yield db


def make_office(db, *replies):
    office = build_test_office(db=db, backend=ScriptedBackend({TICKER: list(replies)}), clock=lambda: NOW)
    office.trade_manager._trade_ids["AAPL"] = 1
    return office


def close(office, price=163.21, reason="tp", ts="2026-06-08T14:00:00Z"):
    office.trade_manager.record_exit_fill(trade_id=1, exit_price=price, exit_reason=reason, ts=ts)


def run_due_reviews(office, now=NOW) -> None:
    """One scheduler pass, waiting for the worker threads."""
    office.run_once(now)
    office._executor.submit(lambda: None).result()
    office._executor.shutdown(wait=True)


def reviews(db) -> list[dict]:
    return [dict(row) for row in db.connection.execute("SELECT * FROM trade_reviews ORDER BY id")]


def tasks(db) -> list[dict]:
    return [dict(row) for row in db.connection.execute("SELECT * FROM scheduled_tasks WHERE source = 'trade_review'")]


def test_a_closed_trade_gets_one_review_from_its_ticker_agent(db):
    office = make_office(db, verdict(), lesson())
    close(office)
    close(office)  # the broker repeats the event
    run_due_reviews(office)

    [review] = reviews(db)
    assert (review["trade_id"], review["author"], review["version"]) == (1, TICKER, 1)
    assert (review["decision_quality"], review["lesson"]) == ("good", "Wait for the competitor's results")
    evidence = json.loads(review["evidence_json"])
    assert (evidence["proposal_id"], evidence["dossier_version"], evidence["known_until"]) == (1, 1, ENTRY)


def test_the_decision_is_judged_without_the_result_or_later_data(db):
    office = make_office(db, verdict(), lesson())
    close(office)
    run_due_reviews(office)

    first, second = office.backend.calls
    seen_first = first.agent.system_prompt + "".join(message.content for message in first.chat_context)
    for known in ("KNOWN trend", "KNOWN approval", "KNOWN margins", "KNOWN risk", "KNOWN headline", "140"):
        assert known in seen_first
    # Exit price, P&L (13.21 x 10), exit time, and everything written or collected after the order.
    for later in ("LATER", "163.21", "132.1", "2026-06-08", "1.32"):
        assert later not in seen_first

    seen_second = "".join(message.content for message in second.chat_context)
    for fact in ("163.21", "132.1", "1.32", "Levels matched the data of the day"):
        assert fact in seen_second
    assert "LATER" not in seen_second


def test_a_review_can_only_record_its_answer(db):
    office = make_office(db, verdict(), lesson())
    close(office)
    run_due_reviews(office)
    assert [[tool.name for tool in call.tools] for call in office.backend.calls] == [["judge_decision"], ["record_lesson"]]


def test_a_partial_exit_is_not_reviewed(db):
    office = make_office(db)
    office.trade_manager.record_partial_exit(1, 4, 160.0, ts="2026-06-05T14:00:00Z")
    assert tasks(db) == []


@pytest.mark.parametrize("failure", [ConnectionError("provider down"), StepResult(content="It was a good trade")])
def test_a_failed_review_is_retried_later_and_blocks_nothing(db, failure):
    office = make_office(db, verdict(), failure)
    close(office)
    run_due_reviews(office)

    assert reviews(db) == []  # the verdict alone is not a review
    assert [trade["id"] for trade in db.trades_to_review()] == [1]
    [task] = tasks(db)
    assert task["status"] == "pending" and task["next_attempt_ts"] > NOW.isoformat()

    office = make_office(db, verdict(), lesson())
    run_due_reviews(office)  # too early
    assert reviews(db) == []
    office = make_office(db, verdict(), lesson())
    run_due_reviews(office, NOW + timedelta(minutes=5))
    assert len(reviews(db)) == 1


def test_after_a_crash_the_review_is_queued_again_once(db):
    office = make_office(db)
    close(office)
    db.connection.execute("UPDATE scheduled_tasks SET status = 'delivered'")  # the process died during the review

    restarted = make_office(db, verdict(), lesson())
    restarted.queue_missing_trade_reviews()
    restarted.queue_missing_trade_reviews()
    assert [task["status"] for task in tasks(db)] == ["delivered", "pending"]
    run_due_reviews(restarted)
    assert len(reviews(db)) == 1
    restarted.queue_missing_trade_reviews()
    assert len(tasks(db)) == 2


def test_trades_closed_before_the_reviews_existed_are_left_alone(db):
    close(make_office(db))
    db.connection.execute("DELETE FROM scheduled_tasks")
    db.connection.execute("UPDATE schema_version SET applied_at = '2026-06-09T00:00:00Z'")
    make_office(db).queue_missing_trade_reviews()
    assert tasks(db) == []


def test_an_unknown_exit_is_not_assessable_and_asks_no_model(db):
    office = make_office(db)
    close(office, price=None, reason="reconciled_unknown")
    run_due_reviews(office)
    [review] = reviews(db)
    assert (review["decision_quality"], review["lesson"]) == ("not_assessable", None)
    assert "exit price" in review["reasoning"]
    assert office.backend.calls == []


def test_without_a_thesis_or_a_proposal_there_is_nothing_to_judge(db):
    db.connection.execute("UPDATE orders SET proposal_id = NULL")
    db.connection.execute("DELETE FROM dossier_versions")
    office = make_office(db)
    close(office)
    run_due_reviews(office)
    assert reviews(db)[0]["decision_quality"] == "not_assessable"
    assert office.backend.calls == []


def test_a_spent_daily_budget_postpones_the_review(db):
    office = make_office(db, verdict(), lesson())
    office.settings.agents["ticker_agent"].daily_budget = 1.0
    db.connection.execute(
        "INSERT INTO llm_calls (ts, agent, model, tokens_in, tokens_out, cost, duration_ms) VALUES (?, ?, 'm', 1, 1, 2.0, 1)",
        ("2026-06-08T01:00:00Z", TICKER),
    )
    close(office)
    run_due_reviews(office)
    assert office.backend.calls == []
    assert tasks(db)[0]["status"] == "pending"


def test_a_placeholder_stop_gives_no_multiple_of_risk(db):
    """When the real stop could not be read at entry, the recorded one is a placeholder."""
    db.connection.execute("UPDATE trades SET events_json = ?", (json.dumps([{"stop_source": "fallback"}]),))
    office = make_office(db, verdict(), lesson())
    close(office)
    run_due_reviews(office)
    assert '"multiple_of_initial_risk": "unknown"' in office.backend.calls[1].chat_context[0].content


def test_the_agent_never_sees_lucas_review_of_the_trade_it_judges(db):
    office = make_office(db, verdict(), lesson())
    close(office)
    db.insert_trade_review(1, "luca", "poor", "SECRET reasoning", "SECRET lesson", {}, ENTRY)
    run_due_reviews(office)
    assert len(office.backend.calls) == 2
    for call in office.backend.calls:
        assert "SECRET" not in call.agent.system_prompt + "".join(m.content or "" for m in call.chat_context)
        assert [tool.name for tool in call.tools] in (["judge_decision"], ["record_lesson"])


def test_a_correction_is_a_new_version(db):
    for quality in ("good", "poor"):
        db.insert_trade_review(1, "luca", quality, "Why", "Lesson", {}, ENTRY)
    assert [(r["version"], r["decision_quality"]) for r in reviews(db)] == [(1, "good"), (2, "poor")]
