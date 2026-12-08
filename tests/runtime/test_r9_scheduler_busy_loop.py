"""Test R9: Scheduler avoids busy-loop when overdue tasks cannot be delivered."""

from __future__ import annotations

from datetime import UTC, datetime

from bootstrap import build_test_office
from config.office_settings import OfficeSettings
from runtime.core import Runtime
from runtime.scheduler import Scheduler
from storage.office_db import OfficeDB
from tests.runtime.test_scheduler import FakeWaiter


def test_r9_scheduler_does_not_busy_loop_when_no_free_slot(tmp_path):
    """When a task is due but all slots are busy (cycles running), scheduler does NOT
    sleep with timeout=0 (busy loop). It applies the safe 1s backoff instead."""
    db = OfficeDB(tmp_path / "test.db")
    fake_waiter = FakeWaiter()
    settings = OfficeSettings(max_parallel=3)
    office = build_test_office(db=db, settings=settings)

    # Insert a task that is due right now
    _ = db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="AAPL",
        when_ts="2026-06-01T10:00:00Z",
        source="agent",
        reason="Test overdue task",
    )

    # Occupy all 3 slots with open cycles so run_once finds free == 0.
    for i in range(3):
        db.open_cycle(
            ticker=f"BUSY{i}",
            status="open",
            opened_ts="2026-06-01T10:00:00Z",
            budget_used={"messages": 0, "subagents": 0, "total": 0},
        )

    rt = Runtime(office=office)
    clock_dt = datetime(2026, 6, 1, 10, 5, 0, tzinfo=UTC)
    scheduler = Scheduler(runtime=rt, clock=lambda: clock_dt, waiter=fake_waiter)

    # Step the scheduler
    scheduler.step()

    # The waiter should NOT have waited for 0.0s (busy loop): safe backoff of 1s.
    assert len(fake_waiter.wait_timeouts) == 1
    timeout = fake_waiter.wait_timeouts[0]
    assert timeout == 1.0, f"expected safe backoff 1.0, got {timeout!r}"
