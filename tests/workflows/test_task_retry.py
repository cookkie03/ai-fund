"""A scheduled task whose delivery fails is tried again, a limited number of times."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from agents.fake_backend import ScriptedBackend
from bootstrap import build_test_office
from storage.office_db import OfficeDB
from workflows.office import Office

NOW = datetime(2026, 6, 1, 10, 0, tzinfo=UTC)


@pytest.fixture
def db(tmp_path) -> OfficeDB:
    return OfficeDB(tmp_path / "office.db")


@pytest.fixture
def office(db) -> Office:
    return build_test_office(db=db, backend=ScriptedBackend({}), clock=lambda: NOW)


def _enqueue(db: OfficeDB, reason: str = "check the breakout") -> int:
    return db.enqueue_scheduled_task(
        agent="portfolio_manager", chat="AAPL", when_ts="2026-06-01T10:00:00Z", source="manual", reason=reason
    )


def _break(monkeypatch, target, name: str, times: int, when=lambda *args, **kwargs: True) -> list[str]:
    """Make ``target.name`` raise for the first ``times`` calls matching ``when``; return the failures."""
    real = getattr(target, name)
    failures: list[str] = []

    def broken(*args, **kwargs):
        if when(*args, **kwargs) and len(failures) < times:
            failures.append(name)
            raise RuntimeError("disk I/O error")
        return real(*args, **kwargs)

    monkeypatch.setattr(target, name, broken)
    return failures


def _run(office: Office, after: timedelta = timedelta()) -> list[str]:
    outcomes = office.run_once(now=NOW + after)
    for future in list(office._running_futures.values()):
        future.result(timeout=10.0)
    return outcomes


def _statuses(db: OfficeDB) -> list[str]:
    return [row["status"] for row in db.connection.execute("SELECT status FROM scheduled_tasks ORDER BY id")]


def _cycles(db: OfficeDB) -> int:
    return db.connection.execute("SELECT COUNT(*) FROM cycles").fetchone()[0]


def test_a_failed_delivery_is_tried_again_after_a_delay(db, office, monkeypatch):
    task_id = _enqueue(db)
    _break(monkeypatch, db, "open_cycle", times=2)

    assert _run(office) == []
    assert db.next_due_ts() == "2026-06-01T10:01:00Z"
    assert _run(office, timedelta(seconds=30)) == []
    assert _run(office, timedelta(minutes=1)) == []  # fails again: the delay doubles
    assert db.next_due_ts() == "2026-06-01T10:03:00Z"

    assert len(_run(office, timedelta(minutes=3))) == 1
    assert db.get_scheduled_task(task_id)["status"] == "delivered"
    assert _cycles(db) == 1


@pytest.mark.parametrize("tasks", [1, 2])
def test_a_task_that_always_fails_stops_and_the_inbox_says_so(db, office, monkeypatch, tasks):
    for i in range(tasks):
        _enqueue(db, f"reason {i}")
    failures = _break(monkeypatch, db, "open_cycle", times=1000)

    for day in range(30):
        _run(office, timedelta(days=day))

    assert len(failures) == 8
    assert _statuses(db) == ["failed"] * tasks
    assert db.next_due_ts() is None
    [item] = [i for i in db.list_inbox() if i["kind"] == "error"]
    assert "reason 0" in item["text"] and "disk I/O error" in item["text"]


def test_merged_tasks_wait_together_and_are_delivered_once(db, office, monkeypatch):
    _enqueue(db, "first")
    _enqueue(db, "second")
    _break(monkeypatch, db, "open_cycle", times=1)

    assert _run(office) == []
    assert _run(office, timedelta(seconds=1)) == []  # the second task must not jump the delay
    assert len(_run(office, timedelta(minutes=1))) == 1
    assert _run(office, timedelta(minutes=2)) == []

    assert _statuses(db)[:2] == ["delivered", "merged"]
    assert _cycles(db) == 1


def test_a_failure_after_the_cycle_opened_leaves_no_cycle_open(db, office, monkeypatch):
    class Events:
        def append(self, **event) -> None:
            pass

    office.event_log = Events()
    _enqueue(db)
    _break(monkeypatch, office.event_log, "append", times=1, when=lambda **event: event["type"] == "cycle.opened")

    assert _run(office) == []
    assert db.count_open_cycles() == 0

    assert len(_run(office, timedelta(minutes=1))) == 1
    assert _statuses(db)[0] == "delivered"


def test_a_retried_message_to_an_open_cycle_is_not_repeated(db, office, monkeypatch):
    cycle_id = db.open_cycle("AAPL", opened_ts="2026-06-01T09:00:00Z")
    _enqueue(db, "price moved")
    pm_chat = db.get_or_create_chat("portfolio_manager", "AAPL")
    # The message to the Portfolio Manager is written, the one to the ticker agent fails.
    _break(monkeypatch, db, "append_message", times=1, when=lambda **message: message["chat_id"] != pm_chat)

    assert _run(office) == []
    assert _run(office, timedelta(minutes=1)) == [str(cycle_id)]

    texts = [m["text"] for m in db.list_messages(pm_chat)]
    assert sum("price moved" in text for text in texts) == 1


def test_a_review_task_survives_a_failed_hand_over_to_a_worker(db, office, monkeypatch):
    """It is marked delivered before it runs, and its attempts also count the reviews that failed."""
    task_id = db.queue_trade_review(7, "AAPL", "2026-06-01T10:00:00Z")
    db.connection.execute("UPDATE scheduled_tasks SET attempts = 20 WHERE id = ?", (task_id,))
    _break(monkeypatch, office._executor, "submit", times=1)

    assert _run(office) == []

    assert db.get_scheduled_task(task_id)["status"] == "pending"
    assert db.next_due_ts() == "2026-06-01T11:00:00Z"


def test_halt_in_the_middle_of_a_pass_keeps_the_merged_tasks_in_the_queue(db, office, monkeypatch):
    _enqueue(db, "check the breakout")
    _enqueue(db, "read the earnings")
    # The halt arrives after run_once has already found the system running.
    monkeypatch.setattr(office, "check_db_size", lambda: office.halt.halt())

    assert _run(office) == []
    assert _statuses(db) == ["pending", "pending"]


def test_the_check_of_a_ticker_cancels_its_unfilled_buy_before_the_cycle(db, office):
    order_id = db.insert_order(
        ticker="AAPL", side="buy", draft={}, draft_hash="h", approval_status="auto", client_order_id="c-1",
        status="submitted", created_ts="2026-05-29T15:00:00Z",
    )
    broker = office.order_flow.broker
    broker_id = broker.submit_bracket("c-1", "AAPL", "buy", 10, 100, 110, 90)
    db.update_order_status(order_id, status="submitted", broker_order_id=broker_id)
    db.enqueue_scheduled_task(
        agent="portfolio_manager", chat="AAPL", when_ts="2026-06-01T00:00:00Z", source="agent", reason="Next check"
    )

    _run(office)

    assert _cycles(db) == 1
    assert broker.cancelled_orders == [broker_id]
    assert db.get_order(order_id)["status"] == "cancelled"
