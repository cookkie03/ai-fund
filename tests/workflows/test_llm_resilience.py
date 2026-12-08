"""LLM resilience: suspension instead of Rimando, queued tasks, alert-first resume.

Follows the conventions of tests/workflows/test_office.py: FakeBracketBroker,
local FakeMarketData/FakeBrokerReader, ScriptedBackend for deterministic failures,
and a fixed clock.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime

import pytest

from agents.backend import NonTransientBackendError, StepResult
from agents.fake_backend import ScriptedBackend
from agents.llm_availability import LlmAvailability
from config.office_settings import OfficeSettings
from execution.order_flow import OrderFlow
from storage.office_db import OfficeDB
from tests.fakes.bracket_broker import FakeBracketBroker
from tools.environment import AgentEnvironment
from workflows.office import Office
from workflows.scheduling import ScheduledTask, TaskSource

FIXED_NOW = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)


class FakeMarketData:
    def quote(self, symbol: str) -> dict:
        return {"symbol": symbol, "price": 100.0, "atr": 2.0}

    def ohlcv(self, symbol: str, interval: str = "1d", limit: int = 100) -> list:
        return []


class FakeBrokerReader:
    def get_account(self) -> dict:
        return {"equity": 100000.0, "cash": 50000.0}

    def get_positions(self) -> list:
        return []


@pytest.fixture
def db(tmp_path) -> OfficeDB:
    return OfficeDB(tmp_path / "office.db")


@pytest.fixture
def broker() -> FakeBracketBroker:
    return FakeBracketBroker()


@pytest.fixture
def settings() -> OfficeSettings:
    return OfficeSettings()


@pytest.fixture
def env(db, fixed_now) -> AgentEnvironment:
    return AgentEnvironment(
        db=db,
        market_data=FakeMarketData(),
        broker_reader=FakeBrokerReader(),
        clock=lambda: fixed_now,
    )


@pytest.fixture
def order_flow(db, broker) -> OrderFlow:
    return OrderFlow(db=db, broker=broker, approval_mode="auto")


@pytest.fixture
def fixed_now() -> datetime:
    return FIXED_NOW


@pytest.fixture
def llm_availability() -> LlmAvailability:
    return LlmAvailability(clock=lambda: FIXED_NOW, base_seconds=30, cap_seconds=1800)


def _make_office(db, backend, env, order_flow, settings, llm_availability, event_log=None):
    return Office(
        db=db,
        backend=backend,
        env_factory=lambda cid: env,
        order_flow=order_flow,
        clock=lambda: FIXED_NOW,
        settings=settings,
        llm_availability=llm_availability,
        sleep_fn=lambda _: None,
        event_log=event_log,
    )


def test_quota_error_suspends_cycle_no_rimando_reenqueues_alert_task(
    db, settings, llm_availability, env, order_flow
):
    """402 quota -> cycle suspended, no Rimando, alert task re-enqueued with resume flag."""
    backend = ScriptedBackend(
        {
            ("portfolio_manager", 0): NonTransientBackendError(
                "HTTP 402 insufficient credits", status_code=402
            )
        }
    )
    office = _make_office(db, backend, env, order_flow, settings, llm_availability)

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=FIXED_NOW,
        source=TaskSource.ALERT_PRICE,
        reason="Price crossed threshold",
        data={"ticker": "AAPL", "price": 150.0},
    )

    outcome = office.deliver(task)

    assert outcome == "suspended"

    # Cycle closed as suspended, not rimando
    assert db.get_active_cycle("AAPL") is None
    rows = db.connection.execute(
        "SELECT outcome FROM cycles WHERE ticker = 'AAPL' ORDER BY id DESC LIMIT 1"
    ).fetchall()
    assert rows[0]["outcome"] == "suspended"

    # No Rimando message in PM chat
    pm_chat = db.get_or_create_chat("portfolio_manager", "AAPL")
    msgs = [m["text"] for m in db.list_messages(pm_chat)]
    assert not any("Rimando" in m for m in msgs)

    # One task re-enqueued with original source (alert) and resume flag
    rows = db.connection.execute(
        "SELECT source, reason, data_json, when_ts, status FROM scheduled_tasks ORDER BY id"
    ).fetchall()
    sources = [r["source"] for r in rows]
    assert sources.count("alert_price") >= 1
    resumed = [r for r in rows if r["source"] == "alert_price"]
    data = json.loads(resumed[-1]["data_json"])
    assert data.get("resumed_after_llm_outage") is True
    assert resumed[-1]["status"] == "pending"
    # when = now (the outage moment)
    assert resumed[-1]["when_ts"] == FIXED_NOW.isoformat().replace("+00:00", "Z")


def test_400_error_keeps_rimando_behaviour(db, settings, llm_availability, env, order_flow):
    """400 malformed request (our bug) keeps the old retry + Rimando behaviour."""
    backend = ScriptedBackend(
        {
            ("portfolio_manager", 0): NonTransientBackendError(
                "HTTP 400 malformed request", status_code=400
            ),
            ("portfolio_manager", 1): NonTransientBackendError(
                "HTTP 400 malformed request", status_code=400
            ),
            ("portfolio_manager", 2): NonTransientBackendError(
                "HTTP 400 malformed request", status_code=400
            ),
        }
    )
    office = _make_office(db, backend, env, order_flow, settings, llm_availability)

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=FIXED_NOW,
        source=TaskSource.AGENT,
        reason="Routine",
        data={},
    )

    outcome = office.deliver(task)

    assert outcome == "rimando"
    rows = db.connection.execute(
        "SELECT outcome FROM cycles WHERE ticker = 'AAPL' ORDER BY id DESC LIMIT 1"
    ).fetchall()
    assert rows[0]["outcome"] == "rimando"
    pm_chat = db.get_or_create_chat("portfolio_manager", "AAPL")
    msgs = [m["text"] for m in db.list_messages(pm_chat)]
    assert any("Rimando" in m for m in msgs)


def test_while_unavailable_delivery_starts_no_cycles_tasks_stay_pending(
    db, settings, llm_availability, env, order_flow
):
    """While unavailable, run_once delivers nothing and tasks stay pending."""
    # Provider already unavailable
    llm_availability.report_failure("quota exhausted", "quota", now=FIXED_NOW)
    backend = ScriptedBackend(
        {
            ("portfolio_manager", 0): NonTransientBackendError(
                "HTTP 402 insufficient credits", status_code=402
            )
        }
    )
    office = _make_office(db, backend, env, order_flow, settings, llm_availability)

    # run_once delivers nothing while unavailable
    assert office.run_once() == []

    # Enqueue an alert task and a scheduled task; both stay pending
    alert_id = office.ingest_external_alert("alert_price", "AAPL", "Price alert")
    sched_id = db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="MSFT",
        when_ts=FIXED_NOW.isoformat().replace("+00:00", "Z"),
        source=TaskSource.AGENT.value,
        reason="Scheduled",
        data={},
    )

    assert office.run_once() == []

    # Both still pending, no cycle opened
    for tid in (alert_id, sched_id):
        row = db.get_scheduled_task(tid)
        assert row["status"] == "pending"
    assert db.get_active_cycle("AAPL") is None
    assert db.get_active_cycle("MSFT") is None


def test_alert_ingested_during_outage_is_kept(db, settings, llm_availability, env, order_flow):
    """Alerts ingested while unavailable are kept as pending tasks (none lost)."""
    llm_availability.report_failure("quota exhausted", "quota", now=FIXED_NOW)
    backend = ScriptedBackend(
        {
            ("portfolio_manager", 0): NonTransientBackendError(
                "HTTP 402 insufficient credits", status_code=402
            )
        }
    )
    office = _make_office(db, backend, env, order_flow, settings, llm_availability)

    alert_id = office.ingest_external_alert("alert_earnings", "AAPL", "Earnings beat")
    row = db.get_scheduled_task(alert_id)
    assert row["status"] == "pending"
    assert row["source"] == "alert_earnings"
    assert office.run_once() == []


def test_after_provider_returns_alerts_delivered_first(db, settings, env, order_flow):
    """When the provider returns, alert sources are delivered before scheduled tasks."""
    llm_availability = LlmAvailability(clock=lambda: FIXED_NOW, base_seconds=30, cap_seconds=1800)
    llm_availability.report_failure("quota exhausted", "quota", now=FIXED_NOW)

    # After recovery the PM step succeeds: every cycle runs a normal (non-suspended) cycle.
    backend = ScriptedBackend(
        lambda agent, chat_context, tools, turn: StepResult(content="OK", done=True)
    )
    office = _make_office(db, backend, env, order_flow, settings, llm_availability)

    # Enqueue a regular scheduled task and an alert task while unavailable
    sched_id = db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="MSFT",
        when_ts=FIXED_NOW.isoformat().replace("+00:00", "Z"),
        source=TaskSource.AGENT.value,
        reason="Scheduled MSFT",
        data={},
    )
    alert_id = db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="AAPL",
        when_ts=FIXED_NOW.isoformat().replace("+00:00", "Z"),
        source=TaskSource.ALERT_PRICE.value,
        reason="Alert AAPL",
        data={},
    )

    # Still unavailable: nothing delivered
    assert office.run_once() == []

    # Provider comes back
    assert llm_availability.report_success(now=FIXED_NOW) is True

    # Now run: alerts delivered first (alert_price before agent in delivery order).
    # Both tasks delivered in a single run_once pass. Both cycles complete normally
    # (not suspended) because the provider is back.
    delivered = office.run_once()
    assert "suspended" not in delivered
    assert db.get_scheduled_task(alert_id)["status"] == "delivered"
    assert db.get_scheduled_task(sched_id)["status"] == "delivered"

    # Alert cycle was opened before the scheduled task's cycle.
    # With both tasks delivered, the alert cycle (AAPL) has a lower cycle ID
    # because it was first in the delivery batch and the lock acquisition order
    # respects the sorted candidate_due order.
    alert_cycle_id = db.connection.execute(
        "SELECT id FROM cycles WHERE ticker = 'AAPL' ORDER BY id DESC LIMIT 1"
    ).fetchone()["id"]
    sched_cycle_id = db.connection.execute(
        "SELECT id FROM cycles WHERE ticker = 'MSFT' ORDER BY id DESC LIMIT 1"
    ).fetchone()["id"]
    assert alert_cycle_id < sched_cycle_id


def test_single_inbox_entry_per_transition_and_events(
    db, settings, llm_availability, env, order_flow
):
    """Exactly one llm.unavailable event + one inbox entry per transition."""
    events = []

    class EventLog:
        def append(self, type, subject, payload, actor, **kw):
            events.append((type, subject, payload, actor))

    office = _make_office(
        db,
        ScriptedBackend(
            {
                ("portfolio_manager", 0): NonTransientBackendError(
                    "HTTP 402 insufficient credits", status_code=402
                )
            }
        ),
        env,
        order_flow,
        settings,
        llm_availability,
        event_log=EventLog(),
    )

    # First failure -> transition: one llm.unavailable event + one inbox entry
    office.deliver(
        ScheduledTask(
            agent="portfolio_manager",
            chat="AAPL",
            when=FIXED_NOW,
            source=TaskSource.ALERT_PRICE,
            reason="Price alert",
            data={},
        )
    )
    unavailable_events = [e for e in events if e[0] == "llm.unavailable"]
    assert len(unavailable_events) == 1
    inbox = db.connection.execute(
        "SELECT COUNT(*) AS c FROM inbox WHERE kind = 'warning'"
    ).fetchone()["c"]
    assert inbox == 1

    # Second failure while still unavailable -> no new event/inbox
    office.deliver(
        ScheduledTask(
            agent="portfolio_manager",
            chat="MSFT",
            when=FIXED_NOW,
            source=TaskSource.AGENT,
            reason="Scheduled",
            data={},
        )
    )
    assert len([e for e in events if e[0] == "llm.unavailable"]) == 1
    inbox = db.connection.execute(
        "SELECT COUNT(*) AS c FROM inbox WHERE kind = 'warning'"
    ).fetchone()["c"]
    assert inbox == 1

    # Recovery -> llm.available event + one inbox entry
    assert office.record_llm_success(now=FIXED_NOW) is True
    available_events = [e for e in events if e[0] == "llm.available"]
    assert len(available_events) == 1
    inbox = db.connection.execute(
        "SELECT COUNT(*) AS c FROM inbox WHERE kind = 'info'"
    ).fetchone()["c"]
    assert inbox == 1
