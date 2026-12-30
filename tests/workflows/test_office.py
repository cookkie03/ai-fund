"""Tests for Office engine and CycleRunner: triggers, cycles, LLM steps, order flow, and halt."""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

import pytest

from agents.backend import ChatMessage, ToolCall
from agents.fake_backend import ScriptedBackend, StepResult
from config.office_settings import BudgetsConfig, OfficeSettings
from execution.order_flow import OrderFlow
from execution.system_halt import SystemHalt
from prompts.loader import load_prompt
from scheduling.tasks import ScheduledTask, TaskSource
from storage.office_db import OfficeDB
from storage.registry import RegistryWriter
from tests.fakes.bracket_broker import FakeBracketBroker
from tools.environment import AgentEnvironment
from workflows.office import Office


def message(to_agent: str, chat: str, text: str) -> ToolCall:
    """The model asks to send a message to another agent."""
    return ToolCall(id=f"msg-{to_agent}-{text}", name="send_message",
                    args={"to_agent": to_agent, "ticker_or_theme": chat, "text": text})


class FakeMarketData:
    def __init__(self) -> None:
        self._quotes = {
            "AAPL": {"symbol": "AAPL", "price": 150.0, "atr": 2.5},
            "MSFT": {"symbol": "MSFT", "price": 300.0, "atr": 4.0},
        }

    def quote(self, symbol: str) -> dict[str, Any]:
        return self._quotes.get(symbol, {"symbol": symbol, "price": 100.0, "atr": 2.0})

    def ohlcv(self, symbol: str, interval: str = "1d", limit: int = 100) -> list[dict[str, Any]]:
        from datetime import datetime, timedelta

        bars = []
        base = 100.0
        start = datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)
        for i in range(35):
            o = base + i
            h = o + 2.0
            low = o - 1.5
            c = o + 1.0
            dt = start + timedelta(days=i)
            bars.append(
                {
                    "ts": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "o": o,
                    "h": h,
                    "l": low,
                    "c": c,
                    "v": 1000,
                }
            )
        return bars

    def news(
        self, symbol: str | None = None, theme: str | None = None, limit: int = 10
    ) -> list[dict[str, Any]]:
        return [{"headline": f"News for {symbol or theme}", "summary": "Sample summary"}]

    def ratings(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        return [{"firm": "Wall St", "rating": "Buy", "target": 200.0}]

    def insiders(self, symbol: str, limit: int = 20) -> list[dict[str, Any]]:
        return [{"name": "CEO", "transaction": "Buy", "shares": 1000}]

    def financials(self, symbol: str) -> dict[str, Any] | list[dict[str, Any]]:
        return {
            "symbol": symbol,
            "revenue": 1000000,
            "net_income": 200000,
        }

    def ratios(self, symbol: str) -> dict[str, Any]:
        return {"pe": 25.0, "debt_to_equity": 0.5}

    def earnings_dates(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        return [{"date": "2026-04-15", "estimate": 1.50}]

    def macro(self, series_id: str) -> list[dict[str, Any]] | dict[str, Any]:
        return [{"series_id": series_id, "value": 3.2, "date": "2026-01-01"}]

    def econ_calendar(self, limit: int = 20) -> list[dict[str, Any]]:
        return [{"event": "FOMC", "date": "2026-03-20"}]

    def sector_perf(self) -> list[dict[str, Any]] | dict[str, Any]:
        return [{"sector": "Technology", "change_pct": 1.5}]


class FakeBrokerReader:
    def __init__(
        self, equity: Decimal = Decimal("100000"), cash: Decimal = Decimal("50000")
    ) -> None:
        self.equity = equity
        self.cash = cash

    def get_account(self) -> dict[str, Any]:
        return {"equity": float(self.equity), "cash": float(self.cash)}

    def get_positions(self) -> list[dict[str, Any]]:
        return []

    def get_orders(self, query: Any = None) -> list[Any]:
        return []


@pytest.fixture
def db(tmp_path) -> OfficeDB:
    return OfficeDB(tmp_path / "office.db")


@pytest.fixture
def broker() -> FakeBracketBroker:
    return FakeBracketBroker()


@pytest.fixture
def fixed_now() -> datetime:
    return datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)


@pytest.fixture
def fake_market_data() -> FakeMarketData:
    return FakeMarketData()


@pytest.fixture
def fake_broker_reader() -> FakeBrokerReader:
    return FakeBrokerReader()


@pytest.fixture
def env(db, fake_market_data, fake_broker_reader, fixed_now) -> AgentEnvironment:
    return AgentEnvironment(
        db=db,
        market_data=fake_market_data,
        broker_reader=fake_broker_reader,
        clock=lambda: fixed_now,
    )


@pytest.fixture
def order_flow(db, broker) -> OrderFlow:
    return OrderFlow(db=db, broker=broker, approval_mode="auto")


def test_deliver_task_opens_cycle_compacts_chat_and_translates_prompt(
    db, broker, env, order_flow, fixed_now
):
    """Test that deliver creates cycle, compacts PM chat, and formats opening prompt with sector view and previous outcome."""
    # Pre-populate securities table and previous cycle
    db.connection.execute(
        "INSERT INTO securities (symbol, name, sector) VALUES ('AAPL', 'Apple Inc.', 'Technology')"
    )

    prev_cycle_id = db.open_cycle("AAPL", status="open", opened_ts="2026-05-30T10:00:00Z")
    db.close_cycle(
        prev_cycle_id,
        outcome="deferred",
        closed_ts="2026-05-30T10:30:00Z",
    )

    # Set prior ticker state decision
    db.set_ticker_state(
        "AAPL",
        {
            "decision": {
                "action": "defer",
                "status": "deferred",
                "reason": "Wait for earnings",
            }
        },
    )

    # Scripted PM that immediately defers
    script = {
        ("ticker:AAPL", 0): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={"ticker":"AAPL", "direction":"hold", "conviction":0.5, "reason":"Review"})], done=True),
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc1",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z", "note": "next"},
                ),
                ToolCall(
                    id="tc2",
                    name="decide_proposal",
                    args={"proposal_id": 1, "action": "defer", "when": "2026-06-03T10:00:00Z", "reason": "Further technical confirmation needed"},
                ),
            ],
            done=True,
        )
    }
    backend = ScriptedBackend(script)

    office = Office(
        db=db,
        backend=backend,
        env_factory=lambda cid: env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=fixed_now,
        source=TaskSource.AGENT,
        reason="Routine weekly review",
        data={"priority": "high"},
    )

    outcome = office.deliver(task)
    assert outcome == "deferred"

    # Check cycles table in DB
    cycles = db.connection.execute(
        "SELECT * FROM cycles WHERE ticker = 'AAPL' ORDER BY id ASC"
    ).fetchall()
    assert len(cycles) == 2
    cur_cycle = cycles[1]
    assert cur_cycle["status"] == "closed"
    assert cur_cycle["outcome"] == "deferred"

    # Check PM chat messages
    pm_chat_id = db.get_or_create_chat("portfolio_manager", "AAPL")
    msgs = db.list_messages(pm_chat_id)

    # Verify summary compaction row
    summaries = [m for m in msgs if m["kind"] == "summary"]
    assert len(summaries) >= 1
    assert "Cycle #" in summaries[0]["text"]

    # Verify opening prompt contains translated task and previous outcome
    originals = [m for m in msgs if m["kind"] == "original"]
    assert len(originals) >= 1
    opening_text = originals[0]["text"]
    assert "Source: Agent Scheduled Check" in opening_text
    assert "Ticker: AAPL" in opening_text
    assert "Reason: Routine weekly review" in opening_text
    assert "Outcome of previous decision: defer (deferred)" in opening_text
    assert "lesson" not in opening_text  # no closed trade on AAPL yet


def test_deliver_to_active_cycle_appends_message_without_duplicate_cycle(
    db, broker, env, order_flow, fixed_now
):
    """Test that a task on an already open ticker cycle appends as a message instead of duplicating the cycle."""
    active_cycle_id = db.open_cycle("AAPL", status="open", opened_ts="2026-06-01T09:00:00Z")

    office = Office(
        db=db,
        backend=ScriptedBackend({}),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=fixed_now,
        source=TaskSource.ALERT_PRICE,
        reason="Price breakout alert",
    )

    ret = office.deliver(task)
    assert ret == active_cycle_id

    # Verify no second cycle was opened
    cycles = db.connection.execute(
        "SELECT * FROM cycles WHERE ticker = 'AAPL' AND status = 'open'"
    ).fetchall()
    assert len(cycles) == 1

    # Verify message appended to PM chat
    pm_chat_id = db.get_or_create_chat("portfolio_manager", "AAPL")
    msgs = db.list_messages(pm_chat_id)
    assert any("[New task during open cycle]" in m["text"] for m in msgs)


def test_full_cycle_analysts_turn_and_pm_accept_submits_order(
    db, broker, env, order_flow, fixed_now
):
    """Stories 23, 46, 57, 63: PM sends opening to analysts, analysts suggest and set coeffs, PM accepts, order submitted to broker."""
    # Step sequence:
    # 1. Ticker agent sends messages to technical and risk analysts
    # 2. Risk analyst Turn 0: sets k_entry & risk_fraction, suggests BUY
    # 3. Technical analyst Turn 0: sets k_stop & k_tp, suggests BUY
    # 4. PM Turn 1: schedules next check and accepts order
    script = {
        ("ticker:AAPL", 0): StepResult(
            tool_calls=[
                message(
                    to_agent="risk_analyst",
                    chat="AAPL",
                    text="Risk Analyst, assesses risk parameters for AAPL",
                ),
                message(
                    to_agent="technical_analyst",
                    chat="AAPL",
                    text="Technical Analyst, analyzes support and resistance for AAPL",
                ),
            ],
            done=True,
        ),
        ("risk_analyst", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="t_risk",
                    name="set_coefficients",
                    args={"ticker": "AAPL", "k_entry": 0.5, "risk_fraction": 0.003},
                ),
                ToolCall(
                    id="t_sug_risk",
                    name="suggest",
                    args={"ticker": "AAPL", "direction": "buy", "conviction": 0.8},
                ),
                message(
                    to_agent="ticker:AAPL", chat="AAPL", text="Risk approved for AAPL"
                )
            ],
            done=True,
        ),
        ("technical_analyst", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="t_tech",
                    name="set_coefficients",
                    args={"ticker": "AAPL", "k_stop": 2.0, "k_tp": 3.5},
                ),
                ToolCall(
                    id="t_sug_tech",
                    name="suggest",
                    args={"ticker": "AAPL", "direction": "buy", "conviction": 0.85},
                ),
                message(
                    to_agent="ticker:AAPL", chat="AAPL", text="Technical setup ready for AAPL"
                )
            ],
            done=True,
        ),
        ("ticker:AAPL", 1): StepResult(tool_calls=[ToolCall(id="prop", name="submit_proposal", args={
            "ticker": "AAPL", "direction": "buy", "conviction": 0.8, "reason": "Convergence"})], done=True),
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="t_sched",
                    name="schedule_next_check",
                    args={
                        "ticker": "AAPL",
                        "when": "2026-06-05T10:00:00Z",
                        "note": "Post-entry check",
                    },
                ),
                ToolCall(
                    id="t_acc",
                    name="decide_proposal",
                    args={
                        "proposal_id": 1,
                        "action": "accept",
                        "reason": "Strong technical and risk convergence",
                    },
                ),
            ],
            done=True,
        ),
    }

    backend = ScriptedBackend(script)
    registry = RegistryWriter(db=db)

    office = Office(
        db=db,
        backend=backend,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        registry=registry,
        sleep_fn=lambda _: None,
    )

    db.connection.execute(
        "INSERT INTO securities (symbol, name, sector) VALUES ('AAPL', 'Apple Inc.', 'Technology')"
    )

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=fixed_now,
        source=TaskSource.AGENT,
        reason="Triggering analysis cycle",
    )

    outcome = office.deliver(task)
    assert outcome == "accepted"

    # Verify Cycle closed with accepted outcome
    cycle_row = db.connection.execute(
        "SELECT * FROM cycles WHERE ticker = 'AAPL' ORDER BY id DESC LIMIT 1"
    ).fetchone()
    assert cycle_row["outcome"] == "accepted"
    assert cycle_row["status"] == "closed"

    # Verify Broker received bracket order
    open_orders = broker.get_open_orders("AAPL")
    assert len(open_orders) == 1
    b_order = open_orders[0]
    assert b_order.symbol == "AAPL"
    assert b_order.side == "buy"
    assert b_order.limit_price > 0
    assert b_order.stop_loss is not None
    assert b_order.take_profit is not None

    # Verify Orders table in DB
    order_in_db = db.connection.execute("SELECT * FROM orders WHERE ticker = 'AAPL'").fetchone()
    assert order_in_db is not None
    assert order_in_db["status"] == "submitted"

    # Verify mandatory future scheduled task exists in scheduled_tasks
    future_tasks = db.connection.execute(
        "SELECT * FROM scheduled_tasks WHERE chat = 'AAPL' AND status = 'pending'"
    ).fetchall()
    assert len(future_tasks) >= 1

    registry.close()


def test_ticker_agent_orchestrates_and_pm_defers_proposal(db, env, order_flow, fixed_now):
    script = {
        ("ticker:AAPL", 0): StepResult(tool_calls=[ToolCall(
            id="p", name="submit_proposal", args={"ticker": "AAPL", "direction": "hold",
                                                    "conviction": 0.8, "reason": "Opportunity"})], done=True),
        ("portfolio_manager", 0): StepResult(tool_calls=[ToolCall(
            id="d", name="decide_proposal", args={"proposal_id": 1, "action": "defer",
                "reason": "Wait", "when": "2026-06-10T10:00:00Z"})], done=True),
    }
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env,
                    order_flow=order_flow, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.AGENT, reason="Analyze")
    assert office.deliver(task) == "deferred"
    assert db.get_agent("ticker:AAPL")["role"] == "ticker_agent"
    assert db.connection.execute("SELECT status FROM proposals").fetchone()[0] == "deferred"


def test_ticker_agent_receives_specialist_reply_before_proposing(db, env, order_flow, fixed_now):
    script = {
        ("ticker:AAPL", 0): StepResult(tool_calls=[
            message(to_agent="technical_analyst", chat="AAPL", text="Analyze"),
            message(to_agent="risk_analyst", chat="AAPL", text="Bear case"),
        ], done=True),
        ("technical_analyst", 0): StepResult(content="Technical view", done=True),
        ("risk_analyst", 0): StepResult(content="Risk view", done=True),
        ("ticker:AAPL", 1): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={
            "ticker": "AAPL", "direction": "buy", "conviction": 0.8, "reason": "Trend"})], done=True),
        ("portfolio_manager", 0): StepResult(tool_calls=[ToolCall(id="d", name="decide_proposal", args={
            "proposal_id": 1, "action": "defer", "reason": "Wait", "when": "2026-06-10T10:00:00Z"})], done=True),
    }
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env,
                    order_flow=order_flow, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.AGENT, reason="Analyze")
    assert office.deliver(task) == "deferred"
    chat_id = db.get_or_create_chat("ticker:AAPL", "AAPL")
    assert any(m["text"] == "Technical view" for m in db.list_messages(chat_id))


def test_parallel_ticker_cycles_keep_their_proposals_separate(tmp_path, env, order_flow, fixed_now):
    from concurrent.futures import ThreadPoolExecutor

    from bootstrap import build_test_office

    def script(agent, context, tools, turn):
        ticker = agent.name.split(":")[-1] if agent.name.startswith("ticker:") else None
        if ticker:
            return StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={
                "ticker": ticker, "direction": "hold", "conviction": 0.5, "reason": ticker})], done=True)
        return StepResult(done=True)

    db_path = tmp_path / "parallel.db"
    db = OfficeDB(db_path)
    office = build_test_office(db=db)
    office.backend = ScriptedBackend(script)
    office.clock = lambda: fixed_now
    office.sleep_fn = lambda _: None
    tasks = [ScheduledTask(agent="portfolio_manager", chat=sym, when=fixed_now,
             source=TaskSource.AGENT, reason="Analyze") for sym in ("AAPL", "MSFT")]
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(office.deliver, tasks))
    assert {r["ticker"] for r in db.connection.execute("SELECT ticker FROM proposals")} == {"AAPL", "MSFT"}
    for ticker in ("AAPL", "MSFT"):
        chat_id = db.get_or_create_chat(f"ticker:{ticker}", ticker)
        messages = db.list_messages(chat_id)
        assert not any(("MSFT" if ticker == "AAPL" else "AAPL") in m["text"] for m in messages)




# The ticker agent consults Technical and Risk before a buy/sell proposal (completeness gate).
_DESK_REPLIES = {
    ("ticker:AAPL", 0): StepResult(tool_calls=[
        message(to_agent="technical_analyst", chat="AAPL", text="Levels?"),
        message(to_agent="risk_analyst", chat="AAPL", text="Bear case?"),
    ], done=True),
    ("technical_analyst", 0): StepResult(content="Uptrend above SMA50", done=True),
    ("risk_analyst", 0): StepResult(content="Risk acceptable", done=True),
}


def test_accepted_proposal_goes_through_risk_gate(db, broker, env, order_flow, fixed_now):
    db.set_ticker_state("AAPL", {"coefficients": {"risk_fraction": 0.003}})
    script = {
        **_DESK_REPLIES,
        ("ticker:AAPL", 1): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={
            "ticker": "AAPL", "direction": "buy", "conviction": 0.8, "reason": "Opportunity"})], done=True),
        ("portfolio_manager", 0): StepResult(tool_calls=[ToolCall(id="d", name="decide_proposal", args={
            "proposal_id": 1, "action": "accept", "reason": "Approve"})], done=True),
    }
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env,
                    order_flow=order_flow, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.AGENT, reason="Analyze")
    assert office.deliver(task) == "accepted"
    assert len(broker.get_open_orders("AAPL")) == 1
    proposal = db.connection.execute("SELECT * FROM proposals").fetchone()
    assert (proposal["status"], proposal["reason"], proposal["decision_reason"]) == ("accepted", "Opportunity", "Approve")
    assert db.connection.execute("SELECT proposal_id FROM orders").fetchone()["proposal_id"] == proposal["id"]
    # The next cycle is told why the PM decided, not why the ticker agent proposed.
    opening = office._build_pm_opening_prompt(task, "AAPL")
    assert "Outcome of previous decision: buy (accepted) - Approve" in opening


@pytest.mark.parametrize(("tool", "args", "linked"), [
    ("accept_order", {"ticker": "AAPL", "action": "buy", "quantity": 42, "reason": "Risk is small"}, True),
    ("defer", {"ticker": "AAPL", "reason": "Risk is small"}, False),
])
def test_direct_pm_decision_is_linked_to_the_proposal_of_the_cycle(
    db, broker, env, order_flow, fixed_now, tool, args, linked
):
    """accept_order and defer do not name a proposal: they answer the one pending in this cycle."""
    db.set_ticker_state("AAPL", {"coefficients": {"risk_fraction": 0.003}})
    script = {
        **_DESK_REPLIES,
        ("ticker:AAPL", 1): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={
            "ticker": "AAPL", "direction": "buy", "conviction": 0.8, "reason": "Opportunity"})], done=True),
        ("portfolio_manager", 0): StepResult(tool_calls=[
            ToolCall(id="s", name="schedule_next_check", args={"ticker": "AAPL", "when": "2026-06-10T10:00:00Z"}),
            ToolCall(id="d", name=tool, args=args),
        ], done=True),
    }
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env,
                    order_flow=order_flow, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    office.deliver(ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                                 source=TaskSource.AGENT, reason="Analyze"))
    proposal = db.connection.execute("SELECT * FROM proposals").fetchone()
    assert (proposal["reason"], proposal["decision_reason"]) == ("Opportunity", "Risk is small")
    # Only a deferred buy keeps its entry price, for the price alert (#21).
    assert (proposal["status"] == "deferred", proposal["proposed_entry"] is not None) == (not linked, not linked)
    orders = [row["proposal_id"] for row in db.connection.execute("SELECT proposal_id FROM orders")]
    assert orders == ([proposal["id"]] if linked else [])


def test_risk_gate_blocks_accepted_ticker_proposal(db, broker, env, order_flow, fixed_now):
    settings = OfficeSettings()
    settings.limits.max_risk_per_trade_fraction = 0.000001
    db.set_ticker_state("AAPL", {"coefficients": {"risk_fraction": 0.003}})
    script = {
        **_DESK_REPLIES,
        ("ticker:AAPL", 1): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={
            "ticker": "AAPL", "direction": "buy", "conviction": 0.8, "reason": "Opportunity"})], done=True),
        ("portfolio_manager", 0): StepResult(tool_calls=[ToolCall(id="d", name="decide_proposal", args={
            "proposal_id": 1, "action": "accept", "reason": "Approve"})], done=True),
    }
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env, settings=settings,
                    order_flow=order_flow, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.AGENT, reason="Analyze")
    assert office.deliver(task) == "auto_deferred"
    assert not broker.get_open_orders("AAPL")
    assert any("Risk Gate" in item["text"] for item in db.list_inbox(unread_only=False))


def test_failed_ticker_agent_falls_back_to_auto_deferral(db, env, order_flow, fixed_now):
    def fail(agent, context, tools, turn):
        raise RuntimeError("ticker: unavailable")

    office = Office(db=db, backend=ScriptedBackend(fail), env_factory=env, order_flow=order_flow,
                    clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.AGENT, reason="Analyze")
    assert office.deliver(task) == "auto_deferred"
    assert db.list_inbox(unread_only=False)
    assert db.due_scheduled_tasks("2026-06-10T00:00:00Z")


def test_risk_gate_rejection_leads_to_auto_deferral_with_reasons_and_future_task(
    db, broker, env, order_flow, fixed_now
):
    """Stories 55, 61: When order is rejected by Risk Gate, message with reasons in PM chat + next trading day task."""
    # Pre-configure settings with tight risk limit that will trigger a block
    settings = OfficeSettings()
    settings.limits.max_risk_per_trade_fraction = 0.000001  # Too tight -> will fail Risk Gate

    script = {
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc_sug",
                    name="suggest",
                    args={"ticker": "AAPL", "direction": "buy", "conviction": 0.9},
                ),
                ToolCall(
                    id="tc_sched",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z"},
                ),
                ToolCall(
                    id="tc_acc",
                    name="accept_order",
                    args={"ticker": "AAPL", "action": "buy", "quantity": 142, "reason": "Try buying"},
                ),
            ],
            done=True,
        )
    }
    backend = ScriptedBackend(script)

    office = Office(
        db=db,
        backend=backend,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        settings=settings,
        sleep_fn=lambda _: None,
    )

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=fixed_now,
        source=TaskSource.MANUAL,
        reason="Manual check",
    )

    outcome = office.deliver(task)
    assert outcome == "auto_deferred"

    # Broker should NOT have received an order
    assert len(broker.get_open_orders()) == 0

    # PM chat contains Auto-deferred message with reason
    pm_chat_id = db.get_or_create_chat("portfolio_manager", "AAPL")
    msgs = db.list_messages(pm_chat_id)
    auto_deferred_msgs = [m for m in msgs if "Auto-deferred:" in m["text"]]
    assert len(auto_deferred_msgs) >= 1
    assert "Reason:" in auto_deferred_msgs[-1]["text"]

    # Verify future scheduled task exists
    future_tasks = db.connection.execute(
        "SELECT * FROM scheduled_tasks WHERE chat = 'AAPL' AND status = 'pending'"
    ).fetchall()
    assert len(future_tasks) >= 1


def test_budget_exhaustion_produces_deterministic_auto_deferral_and_inbox_warning(
    db, broker, env, order_flow, fixed_now
):
    """Stories 30, 31: Cycle budget exhaustion triggers deterministic auto-deferral + Inbox warning + scheduled task."""
    settings = OfficeSettings(budgets=BudgetsConfig(cycle_budget=2))

    # Looping PM that keeps sending messages without deciding
    def infinite_loop(agent, chat_context, tools, turn):
        return StepResult(
            tool_calls=[
                message(to_agent="risk_analyst", chat="AAPL", text=f"Message {turn}")
            ],
            done=False,
        )

    backend = ScriptedBackend(infinite_loop)

    office = Office(
        db=db,
        backend=backend,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        settings=settings,
        sleep_fn=lambda _: None,
    )

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=fixed_now,
        source=TaskSource.AGENT,
        reason="Test loop",
    )

    outcome = office.deliver(task)
    assert outcome == "auto_deferred"

    # Check inbox warning
    inbox = db.list_inbox()
    assert any(item["kind"] == "warning" and "budget" in item["text"] for item in inbox)

    # Check cycle closed with auto-deferral
    cycle = db.connection.execute(
        "SELECT * FROM cycles WHERE ticker = 'AAPL' ORDER BY id DESC LIMIT 1"
    ).fetchone()
    assert cycle["outcome"] == "auto_deferred"
    assert cycle["status"] == "closed"


def test_error_retry_analyst_error_continues_pm_failure_produces_auto_deferral(
    db, broker, env, order_flow, fixed_now
):
    """Story 111, 112, 113: Transient error retried twice. Analyst failure writes to chat & continues; PM failure triggers auto-deferral + Inbox."""
    # Subtest 1: Specialist analyst fails 3 times -> writes error to chat, cycle continues
    script_analyst_failure = {
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                message(to_agent="sentiment_analyst", chat="AAPL", text="Check sentiment")
            ],
            done=True,
        ),
        ("sentiment_analyst", 0): RuntimeError("API connection failure"),
        ("sentiment_analyst", 1): RuntimeError("API connection failure"),
        ("sentiment_analyst", 2): RuntimeError("API connection failure"),
        ("portfolio_manager", 1): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc_sched",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z"},
                ),
                ToolCall(
                    id="tc_def",
                    name="defer",
                    args={"ticker": "AAPL", "reason": "Analyst unavailable"},
                ),
            ],
            done=True,
        ),
    }

    backend1 = ScriptedBackend(script_analyst_failure)
    office1 = Office(
        db=db,
        backend=backend1,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    task1 = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=fixed_now,
        source=TaskSource.AGENT,
        reason="Analyst error test",
    )
    outcome1 = office1.deliver(task1)
    assert outcome1 == "deferred"

    # Check sentiment chat has the recorded error
    sent_chat_id = db.get_or_create_chat("sentiment_analyst", "AAPL")
    sent_msgs = db.list_messages(sent_chat_id)
    assert any("Error" in m["text"] for m in sent_msgs)

    # Subtest 2: PM failure persistently -> auto-deferral + Inbox warning
    script_pm_failure = {
        ("portfolio_manager", 0): RuntimeError("PM LLM completely down"),
        ("portfolio_manager", 1): RuntimeError("PM LLM completely down"),
        ("portfolio_manager", 2): RuntimeError("PM LLM completely down"),
    }
    backend2 = ScriptedBackend(script_pm_failure)
    office2 = Office(
        db=db,
        backend=backend2,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    task2 = ScheduledTask(
        agent="portfolio_manager",
        chat="MSFT",
        when=fixed_now,
        source=TaskSource.AGENT,
        reason="PM failure test",
    )
    outcome2 = office2.deliver(task2)
    assert outcome2 == "auto_deferred"

    # Verify Inbox has error
    inbox = db.list_inbox()
    assert any(i["kind"] == "error" and "Failure of PM" in i["text"] for i in inbox)


def test_market_analyst_activation_produces_scheduled_task_for_watchlist_ticker(
    db, broker, env, order_flow, fixed_now
):
    """Stories 76-80: Standalone Market Analyst message to PM produces scheduled task on watchlist ticker and opens cycle."""
    # Add AAPL to watchlist
    db.add_watchlist("AAPL", note="Key holding")

    script = {
        ("market_analyst", 0): StepResult(
            tool_calls=[
                message(
                    to_agent="portfolio_manager",
                    chat="AAPL",
                    text="Catalyst: new favorable regulatory announcement for AAPL",
                )
            ],
            done=True,
        ),
        # When AAPL cycle opens as a result:
        ("ticker:AAPL", 0): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={"ticker": "AAPL", "direction": "hold", "conviction": 0.5, "reason": "Catalyst"})], done=True),
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc_sched",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z"},
                ),
                ToolCall(
                    id="tc_def",
                    name="decide_proposal",
                    args={"proposal_id": 1, "action": "defer", "when": "2026-06-03T10:00:00Z", "reason": "Catalyst assessed, defer to next session"},
                ),
            ],
            done=True,
        ),
    }

    backend = ScriptedBackend(script)
    office = Office(
        db=db,
        backend=backend,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    market_task = ScheduledTask(
        agent="market_analyst",
        chat="tech_macro",
        when=fixed_now,
        source=TaskSource.ALERT_CALENDAR,
        reason="Scheduled macro review",
    )

    res = office.deliver(market_task)
    assert res == "market_analyst_activated"

    # Verify that scheduled task with source=market_message was created in DB
    market_tasks = db.connection.execute(
        "SELECT * FROM scheduled_tasks WHERE source = 'market_message'"
    ).fetchall()
    assert len(market_tasks) == 1
    assert market_tasks[0]["chat"] == "AAPL"
    # The PM task is queued, not started from inside the market analyst run:
    # the scheduler pass starts it on a free slot.
    assert market_tasks[0]["status"] == "pending"
    office.run_once()
    office._executor.shutdown(wait=True)

    # Verify cycle was opened for AAPL
    cycle = db.connection.execute("SELECT * FROM cycles WHERE ticker = 'AAPL'").fetchone()
    assert cycle is not None
    assert cycle["outcome"] == "deferred"


def test_market_analyst_send_message_tool_call_activates_watchlist_ticker(
    db, broker, env, order_flow, fixed_now
):
    """A send_message tool call from the Market Analyst (not a plain outgoing message) activates the PM."""
    # Add AAPL to watchlist
    db.add_watchlist("AAPL", note="Key holding")

    script = {
        ("market_analyst", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc_msg",
                    name="send_message",
                    args={
                        "to_agent": "portfolio_manager",
                        "ticker_or_theme": "AAPL",
                        "text": "Catalyst: new favorable regulatory announcement for AAPL",
                    },
                )
            ],
            done=True,
        ),
        # When AAPL cycle opens as a result:
        ("ticker:AAPL", 0): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={"ticker": "AAPL", "direction": "hold", "conviction": 0.5, "reason": "Catalyst"})], done=True),
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc_sched",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z"},
                ),
                ToolCall(
                    id="tc_def",
                    name="decide_proposal",
                    args={"proposal_id": 1, "action": "defer", "when": "2026-06-03T10:00:00Z", "reason": "Catalyst assessed, defer to next session"},
                ),
            ],
            done=True,
        ),
    }

    backend = ScriptedBackend(script)
    office = Office(
        db=db,
        backend=backend,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    market_task = ScheduledTask(
        agent="market_analyst",
        chat="tech_macro",
        when=fixed_now,
        source=TaskSource.ALERT_CALENDAR,
        reason="Scheduled macro review",
    )

    res = office.deliver(market_task)
    assert res == "market_analyst_activated"

    # Verify that scheduled task with source=market_message was created in DB
    market_tasks = db.connection.execute(
        "SELECT * FROM scheduled_tasks WHERE source = 'market_message'"
    ).fetchall()
    assert len(market_tasks) == 1
    assert market_tasks[0]["chat"] == "AAPL"
    # The PM task is queued, not started from inside the market analyst run:
    # the scheduler pass starts it on a free slot.
    assert market_tasks[0]["status"] == "pending"
    office.run_once()
    office._executor.shutdown(wait=True)

    # Verify cycle was opened for AAPL
    cycle = db.connection.execute("SELECT * FROM cycles WHERE ticker = 'AAPL'").fetchone()
    assert cycle is not None
    assert cycle["outcome"] == "deferred"


def test_halt_stops_delivery(db, broker, env, order_flow, fixed_now):
    """Story 114: Halt stops delivery immediately."""
    halt = SystemHalt(db)
    halt.halt()
    assert halt.is_halted()

    office = Office(
        db=db,
        backend=ScriptedBackend({}),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    task = ScheduledTask(
        agent="portfolio_manager",
        chat="AAPL",
        when=fixed_now,
        source=TaskSource.AGENT,
        reason="Should be stopped",
    )

    res = office.deliver(task)
    assert res is None

    # No cycle opened
    cycles = db.connection.execute("SELECT * FROM cycles").fetchall()
    assert len(cycles) == 0


def test_run_once_merges_tasks_delivers_and_frees_slot(db, broker, env, order_flow, fixed_now):
    """Test scheduler loop run_once: merges same-chat tasks, starts up to `free`
    cycles non-blocking on the worker pool, and frees the slot when the cycle ends."""
    # Enqueue two tasks for same ticker AAPL at different times
    t1_iso = fixed_now.isoformat().replace("+00:00", "Z")
    t2_iso = (fixed_now + timedelta(minutes=1)).isoformat().replace("+00:00", "Z")

    id1 = db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="AAPL",
        when_ts=t1_iso,
        source="agent",
        reason="Weekly check 1",
    )
    id2 = db.enqueue_scheduled_task(
        agent="portfolio_manager",
        chat="AAPL",
        when_ts=t2_iso,
        source="alert_price",
        reason="Price alert 2",
    )

    script = {
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(
                    id="tc_sched",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z"},
                ),
                ToolCall(
                    id="tc_def",
                    name="defer",
                    args={"ticker": "AAPL", "reason": "Merged tasks evaluated"},
                ),
            ],
            done=True,
        )
    }

    backend = ScriptedBackend(script)
    office = Office(
        db=db,
        backend=backend,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now + timedelta(minutes=5),
        sleep_fn=lambda _: None,
    )

    # run_once must not block while cycles run on the pool: it returns the cycle id
    # immediately (submitted), not the awaited outcome.
    now = fixed_now + timedelta(minutes=5)
    start = time.perf_counter()
    outcomes = office.run_once(now=now)
    elapsed = time.perf_counter() - start
    assert elapsed < 1.0, f"run_once should return quickly, took {elapsed:.2f}s"
    assert len(outcomes) == 1
    cycle_id = int(outcomes[0])

    # Task id2 should be marked as merged into id1
    t2_row = db.get_scheduled_task(id2)
    assert t2_row["status"] == "merged"
    assert t2_row["merged_into"] == id1

    # Task id1 should be marked as delivered
    t1_row = db.get_scheduled_task(id1)
    assert t1_row["status"] == "delivered"

    # The slot should be occupied while the cycle runs on the pool
    assert cycle_id in office._running_futures

    # Wait for the async cycle to finish (bounded poll, not a busy loop)
    future = office._running_futures[cycle_id]
    deadline = time.perf_counter() + 5.0
    while not future.done() and time.perf_counter() < deadline:
        time.sleep(0.01)
    assert future.done(), "Cycle should complete within the timeout"
    # Cycle closed as deferred by the script
    row = db.get_cycle(cycle_id)
    assert row is not None and row["status"] == "closed"
    assert row["outcome"] == "deferred"
    # Slot freed
    assert cycle_id not in office._running_futures or future.done()

    # Second run_once with same time should deliver nothing (task already delivered/merged)
    second_outcomes = office.run_once(now=now)
    assert len(second_outcomes) == 0



def test_pm_sees_tool_results_on_next_step_within_same_turn(db, broker, env, order_flow, fixed_now):
    """Regression: the PM reads a tool, receives the result and decides in the same cycle."""
    seen_tool_messages: list[ChatMessage] = []

    def script(agent, chat_context, tools, turn):
        if agent.name != "portfolio_manager":
            return StepResult(done=True)
        if turn == 0:
            return StepResult(
                tool_calls=[ToolCall(id="r1", name="read_state", args={"ticker": "AAPL"})],
                done=False,
            )
        seen_tool_messages.extend(m for m in chat_context if m.role == "tool")
        return StepResult(
            tool_calls=[
                ToolCall(
                    id="s1",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-05T10:00:00Z", "note": "recheck"},
                ),
                ToolCall(id="d1", name="defer", args={"ticker": "AAPL", "reason": "no setup"}),
            ],
            done=True,
        )

    office = Office(
        db=db,
        backend=ScriptedBackend(script),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        registry=RegistryWriter(db=db),
        sleep_fn=lambda _: None,
    )
    outcome = office.deliver(
        ScheduledTask(
            agent="portfolio_manager",
            chat="AAPL",
            when=fixed_now,
            source=TaskSource.MANUAL,
            reason="test loop",
        )
    )
    assert outcome == "deferred"
    assert seen_tool_messages, "the PM did not receive the tool result"
    assert seen_tool_messages[0].tool_call_id == "r1"


def test_pm_cannot_decide_in_same_step_it_consults_analysts(db, broker, env, order_flow, fixed_now):
    """The PM writes to the analyst and tries to defer immediately: the decision is rejected,
    the analyst responds, the PM decides on the next turn."""
    analyst_turns = {"n": 0}

    def script(agent, chat_context, tools, turn):
        if agent.name == "risk_analyst":
            analyst_turns["n"] += 1
            return StepResult(
                tool_calls=[
                    message(to_agent="portfolio_manager", chat="AAPL", text="Risk ok")
                ],
                done=True,
            )
        if turn == 0:
            return StepResult(
                tool_calls=[
                    ToolCall(
                        id="m1",
                        name="send_message",
                        args={
                            "to_agent": "risk_analyst",
                            "ticker_or_theme": "AAPL",
                            "text": "Evaluate",
                        },
                    ),
                    ToolCall(
                        id="s1",
                        name="schedule_next_check",
                        args={"ticker": "AAPL", "when": "2026-06-05T10:00:00Z", "note": "n"},
                    ),
                    ToolCall(id="d1", name="defer", args={"ticker": "AAPL", "reason": "soon"}),
                ],
                done=True,
            )
        return StepResult(
            tool_calls=[ToolCall(id="d2", name="defer", args={"ticker": "AAPL", "reason": "ok"})],
            done=True,
        )

    office = Office(
        db=db,
        backend=ScriptedBackend(script),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        registry=RegistryWriter(db=db),
        sleep_fn=lambda _: None,
    )
    outcome = office.deliver(
        ScheduledTask(
            agent="portfolio_manager",
            chat="AAPL",
            when=fixed_now,
            source=TaskSource.MANUAL,
            reason="test guard",
        )
    )
    assert analyst_turns["n"] >= 1, "the analyst did not get its turn"
    assert outcome == "deferred"
    errs = db.connection.execute(
        "SELECT COUNT(*) AS c FROM tool_calls WHERE tool = 'defer'"
    ).fetchone()["c"]
    assert errs == 1, "the first defer had to be rejected"


def test_new_cycle_does_not_inherit_previous_decision(db, broker, env, order_flow, fixed_now):
    """Production regression: the second cycle was closing immediately with the first cycle's decision."""

    def script(agent, chat_context, tools, turn):
        return StepResult(
            tool_calls=[
                ToolCall(
                    id=f"s{turn}",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-05T10:00:00Z", "note": "n"},
                ),
                ToolCall(
                    id=f"d{turn}", name="defer", args={"ticker": "AAPL", "reason": f"c{turn}"}
                ),
            ],
            done=True,
        )

    backend = ScriptedBackend(script)
    office = Office(
        db=db,
        backend=backend,
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        registry=RegistryWriter(db=db),
        sleep_fn=lambda _: None,
    )
    for i in range(2):
        office.deliver(
            ScheduledTask(
                agent="portfolio_manager",
                chat="AAPL",
                when=fixed_now + timedelta(hours=i),
                source=TaskSource.MANUAL,
                reason=f"cycle {i}",
            )
        )
    assert len([c for c in backend.calls if c.agent.name == "portfolio_manager"]) >= 2
    reasons = [
        json.loads(r["params_json"])["reason"]
        for r in db.connection.execute("SELECT params_json FROM tool_calls WHERE tool = 'defer'")
    ]
    assert reasons == ["c0", "c1"]


def test_analyst_reply_is_relayed_to_pm_when_not_addressed(db, broker, env, order_flow, fixed_now):
    """Production: the analysts replied in their own chat or to the market analyst and the PM received nothing.
    The final reply still reaches the PM, which then decides."""

    def script(agent, chat_context, tools, turn):
        if agent.name == "risk_analyst":
            return StepResult(content="Risk ok, small size", done=True)
        if turn == 0:
            return StepResult(
                tool_calls=[
                    ToolCall(
                        id="m1",
                        name="send_message",
                        args={
                            "to_agent": "risk_analyst",
                            "ticker_or_theme": "AAPL",
                            "text": "Evaluate",
                        },
                    )
                ],
                done=True,
            )
        assert any("Risk ok" in m.content for m in chat_context), "the PM does not see the response"
        return StepResult(
            tool_calls=[
                ToolCall(
                    id="s1",
                    name="schedule_next_check",
                    args={"ticker": "AAPL", "when": "2026-06-05T10:00:00Z", "note": "n"},
                ),
                ToolCall(id="d1", name="defer", args={"ticker": "AAPL", "reason": "ok"}),
            ],
            done=True,
        )

    office = Office(
        db=db,
        backend=ScriptedBackend(script),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        registry=RegistryWriter(db=db),
        sleep_fn=lambda _: None,
    )
    outcome = office.deliver(
        ScheduledTask(
            agent="portfolio_manager",
            chat="AAPL",
            when=fixed_now,
            source=TaskSource.MANUAL,
            reason="relay",
        )
    )
    assert outcome == "deferred"


def test_stored_legacy_draft_prices_are_rounded_to_cents():
    from decimal import Decimal

    from execution.order_draft import round_to_cents

    assert round_to_cents(350.03732650705064) == Decimal("350.04")
    assert round_to_cents("338.505") == Decimal("338.51")


def test_office_db_size_alert_inbox(db, broker, env, order_flow, fixed_now):
    """Stories 102, 117: Office checks db size on run_once and records inbox alert."""
    settings = OfficeSettings(db_size_alert_mb=1)
    office = Office(
        db=db,
        backend=ScriptedBackend({}),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        settings=settings,
        sleep_fn=lambda _: None,
    )
    # Under limit
    office.run_once()
    assert len(db.list_inbox(unread_only=True)) == 0

    # Exceed limit
    dummy = "x" * (1024 * 1024 + 500)
    db.connection.execute(
        "INSERT INTO blobs (hash, compressed) VALUES ('big_blob', ?)", (dummy.encode(),)
    )
    office.run_once()

    inbox = db.list_inbox(unread_only=True)
    assert any(i["kind"] == "db_size" and "DB size alert" in i["text"] for i in inbox)


def test_office_run_retention(db, broker, env, order_flow, fixed_now):
    """Story 101: Office runs retention job."""
    office = Office(
        db=db,
        backend=ScriptedBackend({}),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )
    res = office.run_retention()
    assert isinstance(res, dict)
    assert "compacted_news" in res
    assert "downsampled_hourly" in res


def test_office_periodic_data_refresh(db, broker, env, order_flow, fixed_now):
    """Story 89: Pre-fetch watchlist and portfolio data periodically."""
    from data.cache import DataCache

    db.add_watchlist("AAPL")
    cache = DataCache(
        db=db,
        providers={
            "prices_ohlcv": lambda s, **kw: [
                {
                    "symbol": s,
                    "ts": "2026-11-18T10:00:00Z",
                    "interval": "1d",
                    "o": 100.0,
                    "h": 105.0,
                    "l": 99.0,
                    "c": 104.0,
                    "v": 1000.0,
                    "source": "test",
                }
            ]
        },
    )

    office = Office(
        db=db,
        backend=ScriptedBackend({}),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )
    office.data_cache = cache
    report = office.refresh_data()
    assert report is not None
    assert "AAPL" in report["tickers"]
    assert report["refreshed"] >= 1


def test_office_ingest_external_alert(db, broker, env, order_flow, fixed_now):
    """Story 12: Ingest external alert transforms to immediate scheduled task and delivers."""
    office = Office(
        db=db,
        backend=ScriptedBackend({}),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )
    task_id = office.ingest_external_alert(
        alert_type="price",
        ticker="AAPL",
        reason="Breakout above 180",
        data={"price": 182.5},
    )
    assert task_id > 0

    task_row = db.get_scheduled_task(task_id)
    assert task_row["agent"] == "portfolio_manager"
    assert task_row["chat"] == "AAPL"
    assert task_row["source"] == "alert_price"
    assert "Breakout above 180" in task_row["reason"]


def test_office_fixed_market_analyst_activations(db, broker, env, order_flow, fixed_now):
    """Story 16: Fixed pre-market activation for Market Analyst."""
    # fixed_now is 2026-06-02 (Tuesday, trading day)
    office = Office(
        db=db,
        backend=ScriptedBackend({}),
        env_factory=env,
        order_flow=order_flow,
        clock=lambda: fixed_now,
        sleep_fn=lambda _: None,
    )

    created_ids = office.ensure_fixed_market_analyst_activations(fixed_now)
    assert len(created_ids) == 1

    tasks = db.connection.execute(
        "SELECT * FROM scheduled_tasks WHERE agent = 'market_analyst' AND source = 'fixed_base'"
    ).fetchall()
    assert len(tasks) == 1

    # Check pre-market task
    premkt = next(t for t in tasks if t["data_json"] and '"pre_market"' in t["data_json"])
    assert "pre-market" in premkt["reason"]
    assert premkt["chat"] == "Macro"

    # Calling again does not duplicate tasks
    second_run = office.ensure_fixed_market_analyst_activations(fixed_now)
    assert len(second_run) == 0


def test_silent_ticker_agent_is_nudged_then_proposes(db, broker, env, order_flow, fixed_now):
    """A coordinator that answers with prose ("shall I proceed?") is reminded instead of closing the cycle."""
    script = {
        ("ticker:AAPL", 0): StepResult(content="Do you want me to proceed with the analysis?", done=True),
        ("ticker:AAPL", 1): StepResult(
            tool_calls=[ToolCall(id="p", name="submit_proposal", args={"ticker": "AAPL", "direction": "hold", "conviction": 0.5, "reason": "Review"})],
            done=True,
        ),
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(id="s", name="schedule_next_check", args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z", "note": "next"}),
                ToolCall(id="d", name="decide_proposal", args={"proposal_id": 1, "action": "defer", "when": "2026-06-03T10:00:00Z", "reason": "Wait"}),
            ],
            done=True,
        ),
    }
    backend = ScriptedBackend(script)
    office = Office(db=db, backend=backend, env_factory=lambda cid: env, order_flow=order_flow,
                    clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.MANUAL, reason="Review", data={})

    assert office.deliver(task) == "deferred"

    ticker_chat = db.get_or_create_chat("ticker:AAPL", "AAPL")
    texts = [m["text"] for m in db.list_messages(ticker_chat)]
    assert any(t.startswith("No one will answer questions") for t in texts)
    first_agent = next(c for c in backend.calls if c.agent.name == "ticker:AAPL").agent
    prompt, _ = load_prompt("ticker_agent")
    assert first_agent.system_prompt.startswith(prompt)
    assert "Current date and time: 2026-06-01 10:00 UTC" in first_agent.system_prompt


def test_coordinator_nudges_are_bounded(db, broker, env, order_flow, fixed_now):
    """After two reminders without action the cycle still ends as auto-deferral (no endless loop)."""
    backend = ScriptedBackend(lambda agent, ctx, tools: StepResult(content="Waiting for instructions.", done=True))
    office = Office(db=db, backend=backend, env_factory=lambda cid: env, order_flow=order_flow,
                    clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.MANUAL, reason="Review", data={})

    assert office.deliver(task) == "auto_deferred"
    coordinator_calls = [c for c in backend.calls if c.agent.name in ("ticker:AAPL", "portfolio_manager")]
    assert len(coordinator_calls) == 3  # first turn + two reminders


def test_saved_settings_survive_restart(tmp_path):
    """A model chosen in Settings is applied again when the office is rebuilt."""
    from bootstrap import _with_saved_settings
    from config.settings_store import SettingsStore

    office_db = OfficeDB(tmp_path / "office.db")
    defaults = OfficeSettings()
    agent = next(iter(defaults.agents))
    with office_db.transaction():
        SettingsStore(office_db, defaults).update({f"agents.{agent}.model": "deepseek/x"}, "test", "tester")

    assert _with_saved_settings(office_db, defaults).get_agent(agent).model == "deepseek/x"


def test_agent_over_daily_budget_is_not_called(db, broker, env, order_flow, fixed_now):
    """A coordinator that spent its daily budget makes no LLM call and the cycle is auto-deferred."""
    from config.office_settings import AgentConfig

    settings = OfficeSettings()
    agents = dict(settings.agents)
    agents["ticker_agent"] = AgentConfig(model="m", daily_budget=1.0)
    agents["portfolio_manager"] = AgentConfig(model="m", daily_budget=1.0)
    settings = settings.model_copy(update={"agents": agents})
    db.connection.execute(
        "INSERT INTO llm_calls (ts, agent, chat_id, model, prompt_hash, tokens_in, tokens_out, cost, duration_ms) "
        "VALUES (?, 'ticker:AAPL', 1, 'm', '', 0, 0, 1.5, 0)",
        (fixed_now.isoformat(),),
    )
    backend = ScriptedBackend({("ticker:AAPL", 0): StepResult(content="x", done=True)})
    office = Office(db=db, backend=backend, env_factory=lambda cid: env, order_flow=order_flow,
                    settings=settings, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.MANUAL, reason="Review", data={})

    assert office.deliver(task) == "auto_deferred"
    assert not [c for c in backend.calls if c.agent.name == "ticker:AAPL"]
    assert any("Daily budget" in r["text"] for r in db.connection.execute("SELECT text FROM inbox"))


def test_accept_without_persisted_draft_reaches_risk_gate(db, broker, env, order_flow, fixed_now):
    """The PM accepts after read_draft computed the draft on the fly: the draft is recomputed."""
    script = {
        ("portfolio_manager", 0): StepResult(
            tool_calls=[
                ToolCall(id="s", name="schedule_next_check", args={"ticker": "AAPL", "when": "2026-06-03T10:00:00Z"}),
                ToolCall(id="a", name="accept_order", args={"ticker": "AAPL", "action": "buy", "quantity": 142, "reason": "Strong thesis"}),
            ],
            done=True,
        )
    }
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env, order_flow=order_flow,
                    clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.MANUAL, reason="Manual check")

    office.deliver(task)
    pm_chat = db.get_or_create_chat("portfolio_manager", "AAPL")
    last = db.list_messages(pm_chat)[-1]["text"]
    # The draft was computed and reached the Risk Gate (which judges the size), instead of
    # stopping at "no valid draft in state".
    assert "No draft" not in last
    assert "exceeds maximum allowed" in last


def test_buy_proposal_without_desk_is_refused(db, env, order_flow, fixed_now):
    """A ticker agent cannot propose a trade without this cycle's Technical and Risk contributions."""
    script = {
        ("ticker:AAPL", 0): StepResult(tool_calls=[ToolCall(id="p", name="submit_proposal", args={
            "ticker": "AAPL", "direction": "buy", "conviction": 0.9, "reason": "Gut feeling"})], done=False),
        ("ticker:AAPL", 1): StepResult(content="ok", done=True),
        ("ticker:AAPL", 2): StepResult(content="ok", done=True),
        ("ticker:AAPL", 3): StepResult(content="ok", done=True),
    }
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env,
                    order_flow=order_flow, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.AGENT, reason="Analyze")
    office.deliver(task)
    assert db.connection.execute("SELECT COUNT(*) FROM proposals").fetchone()[0] == 0
    refused = db.connection.execute(
        "SELECT error FROM tool_calls WHERE tool = 'submit_proposal'"
    ).fetchone()
    assert refused and "technical_analyst" in (refused["error"] or "")


def test_closed_cycle_leaves_no_proposal_waiting(db, env, order_flow, fixed_now):
    """Proposals still pending when the cycle closes follow its outcome, and a new
    proposal for the same ticker supersedes older pending ones."""
    next_cycle = (db.connection.execute("SELECT COALESCE(MAX(id), 0) FROM cycles").fetchone()[0]) + 1
    db.connection.execute(
        "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, cycle_id) "
        "VALUES ('AAPL', 'ticker:AAPL', 'pending', 'hold', 0.5, '2026-06-01T00:00:00Z', 'old', ?)",
        (next_cycle,),
    )
    db.connection.commit()
    script = {("portfolio_manager", 0): StepResult(content="Nothing to do", done=True)}
    office = Office(db=db, backend=ScriptedBackend(script), env_factory=env,
                    order_flow=order_flow, clock=lambda: fixed_now, sleep_fn=lambda _: None)
    task = ScheduledTask(agent="portfolio_manager", chat="AAPL", when=fixed_now,
                         source=TaskSource.MANUAL, reason="Manual check")
    office.deliver(task)
    status = db.connection.execute("SELECT status FROM proposals").fetchone()[0]
    assert status == "deferred"

    # Supersede: a pending proposal from another cycle is closed by a new one.
    db.connection.execute(
        "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, cycle_id) "
        "VALUES ('AAPL', 'ticker:AAPL', 'pending', 'hold', 0.5, '2026-06-01T00:00:00Z', 'stale', 9999)"
    )
    db.connection.commit()
    tools = {t.name: t for t in env.tools_for("ticker:AAPL", None)}
    tools["submit_proposal"].fn(ticker="AAPL", direction="hold", conviction=0.4, reason="fresh look")
    rows = dict(db.connection.execute("SELECT reason, status FROM proposals").fetchall())
    assert rows["stale"] == "deferred" and rows["fresh look"] == "pending"
