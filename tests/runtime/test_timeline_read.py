"""The timeline read: past events, planned tasks and armed alert rules stay apart, with stored times only."""

from datetime import UTC, datetime, timedelta

from bootstrap import build_test_office
from runtime.core import Runtime
from storage.office_db import OfficeDB

NOW = datetime(2026, 12, 22, 15, 0, tzinfo=UTC)


def _iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def _runtime(tmp_path) -> Runtime:
    db = OfficeDB(tmp_path / "office.db")
    return Runtime(office=build_test_office(db=db, clock=lambda: NOW))


def _add_task(db: OfficeDB, ticker: str, when: datetime, source: str = "agent") -> int:
    return db.enqueue_scheduled_task("portfolio_manager", ticker, _iso(when), source, f"Check {ticker}")


def test_empty_office_has_no_past_and_nothing_planned(tmp_path, auth_client):
    timeline = auth_client(_runtime(tmp_path)).get("/v1/read/timeline").json()
    assert timeline["now"] == _iso(NOW)
    assert timeline["past"] == []
    assert timeline["planned"] == []


def test_a_pending_task_is_planned_and_a_delivered_one_is_past(tmp_path):
    rt = _runtime(tmp_path)
    db = rt.office.db
    _add_task(db, "NVDA", NOW + timedelta(hours=2))
    done = _add_task(db, "AMD", NOW - timedelta(hours=1), source="alert_price")
    db.mark_scheduled_task(done, status="delivered")
    rt.event_log.append("task.delivered", f"task:{done}", {"task_id": str(done), "chat": "AMD"}, "office")

    timeline = rt.read.timeline()

    assert [(item["ticker"], item["ts"]) for item in timeline["planned"]] == [("NVDA", _iso(NOW + timedelta(hours=2)))]
    (past,) = timeline["past"]
    assert (past["ticker"], past["source"], past["reason"]) == ("AMD", "alert_price", "Check AMD")


def test_a_task_waiting_for_a_retry_shows_the_time_of_the_retry(tmp_path):
    rt = _runtime(tmp_path)
    task = _add_task(rt.office.db, "NVDA", NOW - timedelta(minutes=5))
    retry = _iso(NOW + timedelta(minutes=1))
    rt.office.db.connection.execute(
        "UPDATE scheduled_tasks SET attempts = 1, next_attempt_ts = ? WHERE id = ?", (retry, task)
    )
    (planned,) = rt.read.timeline()["planned"]
    assert (planned["ts"], planned["attempts"]) == (retry, 1)


def test_calendar_dates_are_planned_only_for_the_next_two_weeks(tmp_path):
    rt = _runtime(tmp_path)
    for days in (-1, 3, 30):
        rt.office.db.insert_calendar_event(
            kind="macro", ts=_iso(NOW + timedelta(days=days)), title=f"CPI {days}", source="test"
        )
    assert [item["reason"] for item in rt.read.timeline()["planned"]] == ["CPI 3"]


def test_armed_rules_name_what_they_watch_and_carry_no_time(tmp_path):
    rt = _runtime(tmp_path)
    rt.office.db.connection.execute("INSERT INTO watchlist (ticker, added_ts) VALUES ('NVDA', ?)", (_iso(NOW),))

    armed = {rule["kind"]: rule for rule in rt.read.timeline()["armed"]}

    assert armed["price"]["tickers"] == ["NVDA"]
    assert armed["earnings"]["tickers"] == []
    assert "ts" not in armed["price"]
    assert [rule["kind"] for rule in rt.read.timeline(ticker="nvda")["armed"]] == ["price"]


def test_filters_by_ticker_and_agent(tmp_path):
    rt = _runtime(tmp_path)
    _add_task(rt.office.db, "NVDA", NOW + timedelta(hours=1))
    _add_task(rt.office.db, "AMD", NOW + timedelta(hours=1))
    for ticker in ("NVDA", "AMD"):
        rt.event_log.append("cycle.closed", "cycle:1", {"cycle_id": 1, "ticker": ticker, "outcome": "deferred"}, "cycle")

    nvda = rt.read.timeline(ticker="nvda")
    assert [item["ticker"] for item in nvda["planned"] + nvda["past"]] == ["NVDA", "NVDA"]
    assert rt.read.timeline(agent="technical_analyst")["planned"] == []


def test_an_order_carries_the_reason_of_the_proposal_it_comes_from(tmp_path):
    rt = _runtime(tmp_path)
    db = rt.office.db
    proposal = db.connection.execute(
        "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason) "
        "VALUES ('NVDA', 'ticker:NVDA', 'accepted', 'buy', 0.7, ?, 'Trend intact')",
        (_iso(NOW),),
    ).lastrowid
    order = db.insert_order(
        ticker="NVDA", side="buy", draft={}, draft_hash="h", approval_status="pending",
        client_order_id="test-order", status="queued", proposal_id=proposal,
    )
    rt.event_log.append("order.created", f"order:{order}", {"order_id": order, "ticker": "NVDA"}, "office")

    (past,) = rt.read.timeline()["past"]

    assert past["reason"] == "Trend intact"


def test_a_market_shock_is_an_armed_rule_with_its_thresholds_and_no_instrument(tmp_path):
    rt = _runtime(tmp_path)

    armed = {rule["kind"]: rule for rule in rt.read.timeline()["armed"]}

    assert armed["market"]["tickers"] == []
    assert armed["market"]["settings"] == {"enabled": True, "thresholds": {"SPY": 0.02, "TLT": 0.015}}
    assert "market" not in [rule["kind"] for rule in rt.read.timeline(ticker="SPY")["armed"]]


def test_a_trade_review_is_about_the_ticker_of_the_trade_not_about_its_chat(tmp_path):
    rt = _runtime(tmp_path)
    db = rt.office.db
    task = db.queue_trade_review(12, "NVDA", _iso(NOW - timedelta(minutes=1)))

    (planned,) = rt.read.timeline(ticker="NVDA")["planned"]
    assert (planned["ticker"], planned["source"]) == ("NVDA", "trade_review")

    rt.event_log.append("task.delivered", f"task:{task}", {"task_id": str(task), "chat": "review:12"}, "office")
    (delivered,) = rt.read.timeline(ticker="NVDA")["past"]
    assert delivered["ticker"] == "NVDA"


def test_a_written_review_is_a_past_event_with_its_judgement(tmp_path):
    rt = _runtime(tmp_path)
    payload = {"trade_id": 12, "ticker": "NVDA", "decision_quality": "good"}
    rt.event_log.append("trade.reviewed", "trade:12", payload, "ticker:NVDA")

    (past,) = rt.read.timeline(ticker="NVDA")["past"]

    assert (past["type"], past["status"], past["agent"]) == ("trade.reviewed", "good", "ticker:NVDA")
