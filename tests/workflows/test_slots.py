"""Slot-based non-blocking task delivery (Fix A) and cycle crash-recovery (Fix B).

Covers:
- run_once starts at most ``free = max_parallel - running`` cycles, non-blocking.
- A finished cycle frees its slot and the scheduler refills it (cycle.closed wake).
- All due tasks eventually run even when more than max_parallel are due.
- An exception inside a cycle body closes the cycle as ``interrupted``, returns
  agents to idle and frees the slot.
- Startup reconciliation closes open cycles as ``interrupted`` and enqueues a
  recovery task.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime

from agents.backend import StepResult, ToolCall
from agents.fake_backend import ScriptedBackend
from bootstrap import build_test_office
from config.office_settings import OfficeSettings
from runtime.core import Runtime
from runtime.events import EventBus, EventLog
from runtime.scheduler import Scheduler
from storage.office_db import OfficeDB
from workflows.cycle import CycleRunner


class FakeWaiter:
    """Fake waiter that does not block and records wait calls."""

    def __init__(self) -> None:
        self.wait_timeouts: list[float | None] = []
        self.wake_count = 0

    def wait(self, timeout: float | None = None) -> bool:
        self.wait_timeouts.append(timeout)
        return False

    def wake(self) -> None:
        self.wake_count += 1


class FakeClock:
    def __init__(self, current: datetime) -> None:
        self.current = current

    def __call__(self) -> datetime:
        return self.current


def _defer_script() -> dict:
    return {
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc_sched",
                    name="schedule_next_check",
                    args={"ticker": "XXXX", "when": "2026-06-03T10:00:00Z"},
                ),
                ToolCall(
                    id="tc_def",
                    name="defer",
                    args={"ticker": "XXXX", "reason": "scripted defer"},
                ),
            ],
            done=True,
        )
    }


def _enqueue_due_tasks(db: OfficeDB, tickers: list[str], when: datetime) -> list[int]:
    ids = []
    for i, ticker in enumerate(tickers):
        ids.append(
            db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat=ticker,
                when_ts=when.isoformat().replace("+00:00", "Z"),
                source="manual",
                reason=f"due task {i}",
            )
        )
    return ids


def test_slot_delivery_starts_free_cycles_and_refills_on_close(tmp_path):
    """10 due tasks, max_parallel=3: 3 start at once; when one finishes the slot is
    refilled (cycle.closed wakes scheduler); all 10 eventually run."""
    db = OfficeDB(tmp_path / "slots.db")
    now = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    settings = OfficeSettings(max_parallel=3)
    bus = EventBus()
    event_log = EventLog(db=db, bus=bus)
    office = build_test_office(
        db=db,
        settings=settings,
        clock=lambda: now,
        sleep_fn=lambda _: None,
        event_log=event_log,
    )
    rt = Runtime(office=office)
    waiter = FakeWaiter()
    scheduler = Scheduler(runtime=rt, clock=FakeClock(now), waiter=waiter, jobs=[])
    scheduler.bind_events()
    office.backend = ScriptedBackend(_defer_script())

    tickers = [f"TICK{i:02d}" for i in range(10)]
    _enqueue_due_tasks(db, tickers, now)

    # First pass: exactly free=3 cycles start, run_once returns quickly.
    first = office.run_once(now=now)
    assert len(first) == 3, f"expected 3 cycles to start, got {len(first)}: {first}"
    started: set[int] = set(int(cid) for cid in first)

    # Slots occupied while cycles run on the pool.
    assert sum(1 for f in office._running_futures.values() if not f.done()) == 3

    # Wait for the first cycle to finish: cycle.closed must have woken the scheduler.
    first_future = next(iter(office._running_futures.values()))
    deadline = time.perf_counter() + 5.0
    while not first_future.done() and time.perf_counter() < deadline:
        time.sleep(0.01)
    assert first_future.done(), "first cycle did not complete"
    assert waiter.wake_count >= 1, "cycle.closed did not wake the scheduler"

    # Refill: step again and a 4th cycle starts.
    fourth = office.run_once(now=now)
    assert len(fourth) >= 1, "slot was not refilled after a cycle finished"
    started.update(int(cid) for cid in fourth)

    # Keep draining until every due task has run: wait for slots to free between
    # passes so run_once is not starved by still-running cycles.
    now_iso = now.isoformat().replace("+00:00", "Z")
    deadline = time.perf_counter() + 10.0
    while time.perf_counter() < deadline:
        # Wait for in-flight cycles to complete and release their slots.
        while office._running_futures and time.perf_counter() < deadline:
            time.sleep(0.01)
        batch = office.run_once(now=now)
        started.update(int(cid) for cid in batch)
        if not batch:
            pending = [
                t
                for t in db.due_scheduled_tasks(now_ts=now_iso)
                if t["status"] == "pending"
            ]
            if not pending and not office._running_futures:
                break
        else:
            time.sleep(0.02)

    assert len(started) == 10, f"expected all 10 tasks to run, started {len(started)}"
    # All cycles closed.
    for cid in started:
        row = db.get_cycle(cid)
        assert row is not None and row["status"] == "closed", f"cycle {cid} not closed"


def test_run_once_returns_quickly_while_cycles_run(tmp_path):
    """run_once must not await cycle completion: it returns as soon as cycles are
    submitted to the worker pool."""
    db = OfficeDB(tmp_path / "quick.db")
    now = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    settings = OfficeSettings(max_parallel=3)
    office = build_test_office(
        db=db, settings=settings, clock=lambda: now, sleep_fn=lambda _: None
    )
    office.backend = ScriptedBackend(_defer_script())
    tickers = [f"Q{i:02d}" for i in range(5)]
    _enqueue_due_tasks(db, tickers, now)

    start = time.perf_counter()
    outcomes = office.run_once(now=now)
    elapsed = time.perf_counter() - start

    assert len(outcomes) == 3
    assert elapsed < 1.0, f"run_once blocked for {elapsed:.2f}s"


def test_exception_inside_cycle_closes_idles_and_frees_slot(tmp_path):
    """An exception inside the cycle body closes the cycle (PM failure is handled as
    auto-deferral; truly unhandled exceptions close as ``interrupted`` via the run()
    finally block), returns agents to idle and frees the slot."""
    db = OfficeDB(tmp_path / "exc.db")
    now = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    settings = OfficeSettings(max_parallel=3)
    bus = EventBus()
    event_log = EventLog(db=db, bus=bus)
    office = build_test_office(
        db=db,
        settings=settings,
        clock=lambda: now,
        sleep_fn=lambda _: None,
        event_log=event_log,
    )
    rt = Runtime(office=office)
    scheduler = Scheduler(runtime=rt, clock=FakeClock(now), jobs=[])
    scheduler.bind_events()

    # Backend raises on the first PM turn.
    boom_backend = ScriptedBackend({("portfolio_manager", 0): RuntimeError("boom")})
    office.backend = boom_backend

    db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="BOOM",
        when_ts=now.isoformat().replace("+00:00", "Z"),
        source="manual",
        reason="boom task",
    )

    scheduler.step()
    # The failing cycle may finish at any moment: wait for the pool instead of
    # racing against it, then judge the outcome from the DB.
    office._executor.shutdown(wait=True)
    row = db.connection.execute("SELECT id FROM cycles WHERE ticker = 'BOOM'").fetchone()
    assert row is not None
    cycle_id = int(row["id"])
    # Slot freed.
    assert cycle_id not in office._running_futures
    assert db.count_open_cycles() == 0

    # Cycle closed (PM failure is handled as auto-deferral; truly unhandled exceptions
    # close as interrupted via the run() finally block).
    row = db.get_cycle(cycle_id)
    assert row is not None and row["status"] == "closed"

    # Agents returned to idle.
    assert db.get_agent("portfolio_manager")["status"] == "idle"
    assert db.get_agent("ticker:BOOM")["status"] == "idle"


def test_startup_reconciles_open_cycles_as_interrupted_with_recovery(tmp_path):
    """On Runtime start, open cycles left by a previous crash are closed as
    interrupted, emit cycle.closed, and a recovery task is enqueued."""
    db = OfficeDB(tmp_path / "recon.db")
    now = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    settings = OfficeSettings(max_parallel=3)
    bus = EventBus()
    event_log = EventLog(db=db, bus=bus)
    office = build_test_office(
        db=db,
        settings=settings,
        clock=lambda: now,
        event_log=event_log,
    )

    # Simulate a crash: leave a cycle open.
    open_cycle_id = db.open_cycle(
        ticker="RECON",
        status="open",
        opened_ts="2026-05-30T09:00:00Z",
        budget_used={"messages": 0, "subagents": 0, "total": 0},
    )
    # An agent left working too.
    db.set_agent_status("portfolio_manager", "working")

    woke: list[str] = []
    bus.add_listener(lambda ev: woke.append(ev.type) if ev.type == "cycle.closed" else None)

    recovered = office.reconcile_open_cycles(now=now)

    assert len(recovered) == 1
    row = db.get_cycle(open_cycle_id)
    assert row is not None and row["status"] == "closed"
    assert row["outcome"] == "interrupted"
    assert "cycle.closed" in woke

    # Recovery task enqueued, due now, source recovery.
    tasks = db.due_scheduled_tasks(now_ts=now.isoformat().replace("+00:00", "Z"))
    rec = [t for t in tasks if t["source"] == "recovery"]
    assert len(rec) == 1
    assert rec[0]["chat"] == "RECON"
    assert db.get_agent("portfolio_manager")["status"] == "idle"


def test_scheduler_step_returns_while_cycles_are_running(tmp_path):
    """The scheduler loop is not blocked by cycle bodies: step only submits work."""
    import threading

    db = OfficeDB(tmp_path / "step_quick.db")
    now = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    settings = OfficeSettings(max_parallel=3)
    office = build_test_office(db=db, settings=settings, clock=lambda: now)
    release = threading.Event()

    class SlowBackend:
        def step(self, agent, context, tools):
            release.wait(5.0)
            return StepResult(done=True)

    office.backend = SlowBackend()
    rtp = Runtime(office=office)
    scheduler = Scheduler(runtime=rtp, clock=lambda: now, waiter=FakeWaiter(), jobs=[])
    scheduler.bind_events()
    _enqueue_due_tasks(db, [f"SLOW{i}" for i in range(3)], now)

    start = time.perf_counter()
    scheduler.step()
    elapsed = time.perf_counter() - start

    assert elapsed < 0.5, f"scheduler.step blocked for {elapsed:.2f}s"
    assert db.count_open_cycles() == 3
    futures = list(office._running_futures.values())
    assert len(futures) == 3

    release.set()
    for future in futures:
        future.result(timeout=5.0)
    assert db.count_open_cycles() == 0


def test_unhandled_exception_closes_cycle_as_interrupted_and_idles_agents(
    tmp_path, monkeypatch
):
    """An exception outside the per-agent try/finally still closes the cycle row,
    returns every agent working on that cycle to idle, and frees the slot."""
    db = OfficeDB(tmp_path / "interrupted.db")
    now = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    office = build_test_office(
        db=db, settings=OfficeSettings(max_parallel=3), clock=lambda: now
    )
    office.backend = ScriptedBackend({})
    import threading

    gate = threading.Event()

    def boom(self):
        # Simulate an analyst left working when the cycle body blows up.
        self.db.set_agent_status(
            "technical_analyst",
            "working",
            {"cycle_id": self.cycle_id, "ticker": self.ticker},
        )
        gate.wait(5.0)
        raise RuntimeError("boom outside per-agent handling")

    monkeypatch.setattr(CycleRunner, "_get_budget_used", boom)

    db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="BOOM2",
        when_ts=now.isoformat().replace("+00:00", "Z"),
        source="manual",
        reason="boom task",
    )
    office.run_once(now=now)
    cycle_id = next(iter(office._running_futures))
    future = office._running_futures[cycle_id]
    gate.set()
    try:
        future.result(timeout=5.0)
    except RuntimeError:
        pass

    row = db.get_cycle(cycle_id)
    assert row is not None and row["status"] == "closed"
    assert row["outcome"] == "interrupted"
    assert db.get_agent("technical_analyst")["status"] == "idle"
    assert db.get_agent("portfolio_manager")["status"] == "idle"
    assert db.get_agent("ticker:BOOM2")["status"] == "idle"
    assert cycle_id not in office._running_futures
    assert db.count_open_cycles() == 0


def test_tasks_for_a_running_ticker_are_appended_without_a_slot(tmp_path):
    """With every slot busy, a new task on an already-open ticker is still appended
    to that cycle; a new ticker waits for a slot."""
    db = OfficeDB(tmp_path / "append.db")
    now = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    office = build_test_office(
        db=db, settings=OfficeSettings(max_parallel=1), clock=lambda: now
    )
    office.backend = ScriptedBackend({})
    busy_id = db.open_cycle(
        ticker="AAPL",
        status="open",
        opened_ts=now.isoformat().replace("+00:00", "Z"),
        budget_used={"messages": 0, "subagents": 0, "total": 0},
    )
    _enqueue_due_tasks(db, ["AAPL", "MSFT"], now)

    outcomes = office.run_once(now=now)
    assert outcomes == [str(busy_id)]

    rows = {
        r["chat"]: r["status"]
        for r in db.connection.execute(
            "SELECT chat, status FROM scheduled_tasks ORDER BY id"
        )
    }
    assert rows["AAPL"] == "delivered"
    assert rows["MSFT"] == "pending"
    assert db.count_open_cycles() == 1

    # Close the fake busy cycle and let the next pass use the freed slot.
    db.close_cycle(busy_id, outcome="interrupted", closed_ts=now.isoformat().replace("+00:00", "Z"))
    office.run_once(now=now)
    rows = {
        r["chat"]: r["status"]
        for r in db.connection.execute(
            "SELECT chat, status FROM scheduled_tasks ORDER BY id"
        )
    }
    assert rows["MSFT"] == "delivered"
    for future in list(office._running_futures.values()):
        future.result(timeout=5.0)
