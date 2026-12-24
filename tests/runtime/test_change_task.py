"""A task still in the queue can be cancelled, started now or moved; one that has started cannot (#121)."""

from datetime import UTC, datetime, timedelta

import pytest
from pydantic import ValidationError

from runtime.command_dispatch import RuntimeContext
from runtime.commands import ChangeTask
from runtime.handlers import handle_change_task
from tests.runtime.test_timeline_read import NOW, _add_task, _iso, _runtime


def _change(rt, task_id, action, when=None):
    ctx = RuntimeContext(office=rt.office, event_log=rt.event_log, event_bus=rt.bus, runtime=rt)
    return handle_change_task(ctx, ChangeTask(task_id=task_id, action=action, when_ts=when), "luca")


def test_a_cancelled_task_leaves_the_queue_and_stays_in_the_past(tmp_path):
    rt = _runtime(tmp_path)
    task = _add_task(rt.office.db, "NVDA", NOW + timedelta(hours=2))

    assert _change(rt, task, "cancel").ok
    again = _change(rt, task, "cancel")

    timeline = rt.read.timeline()
    assert timeline["planned"] == []
    (past,) = timeline["past"]
    assert (past["type"], past["ticker"], past["reason"], past["actor"]) == ("task.cancelled", "NVDA", "Check NVDA", "luca")
    assert not again.ok and "cancelled" in again.reasons[0]


def test_a_task_waiting_for_a_retry_starts_now(tmp_path):
    rt = _runtime(tmp_path)
    task = _add_task(rt.office.db, "NVDA", NOW - timedelta(hours=1))
    rt.office.db.connection.execute("UPDATE scheduled_tasks SET next_attempt_ts = ?", (_iso(NOW + timedelta(hours=1)),))
    assert rt.office.db.due_scheduled_tasks(_iso(NOW)) == []
    assert _change(rt, task, "run_now").ok
    assert [row["id"] for row in rt.office.db.due_scheduled_tasks(_iso(NOW))] == [task]


def test_a_task_moves_to_a_future_time_kept_in_utc(tmp_path):
    rt = _runtime(tmp_path)
    task = _add_task(rt.office.db, "NVDA", NOW + timedelta(hours=2))
    assert _change(rt, task, "move", datetime.fromisoformat("2026-12-24T10:00:00+01:00")).ok
    assert rt.office.db.get_scheduled_task(task)["when_ts"] == "2026-12-24T09:00:00Z"
    assert not _change(rt, task, "move", NOW - timedelta(minutes=1)).ok


@pytest.mark.parametrize("status", ["delivered", "merged", "failed"])
def test_a_task_that_left_the_queue_is_not_touched(tmp_path, status):
    rt = _runtime(tmp_path)
    task = _add_task(rt.office.db, "NVDA", NOW)
    rt.office.db.mark_scheduled_task(task, status=status)
    assert not _change(rt, task, "run_now").ok
    assert rt.office.db.get_scheduled_task(task)["status"] == status


def test_a_trade_review_is_not_cancelled_and_an_unknown_task_is_refused(tmp_path):
    rt = _runtime(tmp_path)
    review = _add_task(rt.office.db, "NVDA", NOW, source="trade_review")
    assert not _change(rt, review, "cancel").ok
    assert not _change(rt, 999, "cancel").ok


@pytest.mark.parametrize("fields", [{"action": "move"}, {"action": "cancel", "when_ts": NOW}, {"action": "move", "when_ts": datetime(2027, 1, 1)}])
def test_a_time_goes_only_with_a_move_and_needs_its_zone(fields):
    with pytest.raises(ValidationError):
        ChangeTask(task_id=1, **fields)


def test_an_order_waiting_for_approval_shows_when_it_expires(tmp_path):
    rt = _runtime(tmp_path)
    rt.office.db.insert_order("NVDA", "buy", {"symbol": "NVDA"}, "hash", "pending", "client-1", status="pending")
    job = next(j for j in rt.scheduler.jobs if j.name == "expire_pending")
    job.next_due = job.next_run(NOW)
    (planned,) = rt.read.timeline()["planned"]
    assert (planned["type"], planned["ts"]) == ("order_expiry", datetime(2026, 12, 22, 20, tzinfo=UTC).isoformat().replace("+00:00", "Z"))
