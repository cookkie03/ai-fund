"""How the Office runs its agents: with the real Pi process, after failures, and when AI Fund stops."""

import json
import shutil
import time
from datetime import UTC, datetime

import pytest

from agents.backend import ToolCall, Usage
from agents.fake_backend import ScriptedBackend, StepResult
from agents.pi_harness import PI_DIR
from bootstrap import _build_harness, build_test_office
from config.office_settings import OfficeSettings
from runtime.commands import BridgeSay, BridgeStop
from runtime.core import Runtime
from scheduling.tasks import ScheduledTask, TaskSource
from storage.office_db import OfficeDB
from storage.registry import RegistryWriter
from tests.agents.fake_llm_server import FakeLlmServer

needs_pi = pytest.mark.skipif(
    shutil.which("node") is None or not (PI_DIR / "node_modules").is_dir(),
    reason="Pi is not installed (npm ci --ignore-scripts in agents/pi)",
)

PROPOSE = {"id": "p", "name": "submit_proposal",
           "args": {"ticker": "AAPL", "direction": "hold", "conviction": 0.5, "reason": "Review"}}
DEFER = {"id": "d", "name": "decide_proposal",
         "args": {"proposal_id": 1, "action": "defer", "reason": "Wait", "when": "2027-01-15T10:00:00Z"}}


def task(agent="portfolio_manager", chat="AAPL") -> ScheduledTask:
    return ScheduledTask(agent=agent, chat=chat, when=datetime.now(UTC), source=TaskSource.MANUAL, reason="check")


def calls(*names_and_args) -> list[ToolCall]:
    return [ToolCall(**call) for call in names_and_args]


def write_to(agent: str) -> dict:
    return {"id": f"m-{agent}", "name": "send_message",
            "args": {"to_agent": agent, "ticker_or_theme": "AAPL", "text": "Levels?"}}


def pi_runtime(db: OfficeDB, server: FakeLlmServer) -> Runtime:
    """A Runtime whose agents run on Pi, with the account's LLM settings as in production."""
    env = {"LLM_BASE_URL": server.url, "LLM_MODEL": "fake", "LLM_API_KEY": "k"}
    office = build_test_office(db=db, backend=_build_harness("pi", env, db), sleep_fn=lambda _: None)
    office.llm_env = env
    office.registry = RegistryWriter(db)
    runtime = Runtime(office=office)
    runtime.env = env
    return runtime


def events(db: OfficeDB, type_: str) -> list[dict]:
    rows = db.connection.execute("SELECT payload FROM events WHERE type = ? ORDER BY id", (type_,))
    return [json.loads(row["payload"]) for row in rows]


@needs_pi
def test_a_whole_cycle_runs_on_pi(tmp_path):
    """Ticker agent proposes, Portfolio Manager decides: two agents, real tools, account endpoint."""
    db = OfficeDB(tmp_path / "office.db")
    script = [
        {"tool_calls": [PROPOSE], "usage": {"prompt_tokens": 50, "completion_tokens": 5, "cost": 0.01}},
        {"content": "Proposal sent"},
        {"tool_calls": [DEFER]},
        {"content": "Deferred"},
    ]
    with FakeLlmServer(script) as server:
        runtime = pi_runtime(db, server)
        assert runtime.office.deliver(task()) == "deferred"
        ticker_request, _, pm_request, *_ = server.requests

    assert db.connection.execute("SELECT status FROM proposals").fetchone()[0] == "deferred"
    # Each agent reads its own prompt and gets its own tools.
    assert "decide_proposal" not in {t["function"]["name"] for t in ticker_request["tools"]}
    assert "decide_proposal" in {t["function"]["name"] for t in pm_request["tools"]}
    assert ticker_request["messages"][0]["content"] != pm_request["messages"][0]["content"]

    runs = events(db, "agent.run_finished")
    assert [r["agent"] for r in runs] == ["ticker:AAPL", "portfolio_manager"]
    assert {r["status"] for r in runs} == {"ok"}
    assert {(r["ticker"], r["harness"]) for r in runs} == {("AAPL", "pi")}
    assert len({r["cycle_id"] for r in runs}) == 1

    runtime.office.registry.close()
    row = db.connection.execute("SELECT * FROM llm_calls ORDER BY id LIMIT 1").fetchone()
    assert (row["agent"], row["model"], row["tokens_in"], row["cost"]) == ("ticker:AAPL", "fake", 50, 0.01)


@needs_pi
def test_the_bridge_runs_on_pi_and_stops_while_the_model_is_answering(tmp_path):
    db = OfficeDB(tmp_path / "office.db")
    read = {"id": "r", "name": "read_portfolio", "args": {}}
    with FakeLlmServer([{"tool_calls": [read]}, {"content": "All good."}, 20.0]) as server:
        runtime = pi_runtime(db, server)

        def say(text, conversation_id=None):
            command = BridgeSay(conversation_id=conversation_id, text=text)
            return runtime.execute(command, actor="luca").data["conversation_id"]

        def wait_until(condition):
            deadline = time.monotonic() + 10
            while not condition():
                assert time.monotonic() < deadline
                time.sleep(0.02)

        conversation = say("How is the portfolio?")
        wait_until(lambda: db.get_bridge_conversation(conversation)["status"] == "idle"
                   and len(server.requests) == 2)
        assert db.list_bridge_messages(conversation)[-1]["text"] == "All good."

        say("Think for long", conversation)
        wait_until(lambda: len(server.requests) == 3)
        runtime.execute(BridgeStop(conversation_id=conversation), actor="luca")
        wait_until(lambda: db.list_bridge_messages(conversation)[-1]["text"] == "Turn interrupted on request.")
    assert [r["status"] for r in events(db, "agent.run_finished")] == ["ok", "RunCancelled"]


def test_a_retry_starts_after_the_tools_already_run():
    script = {
        ("ticker:AAPL", 0): StepResult(tool_calls=calls(write_to("technical_analyst")), done=False),
        ("ticker:AAPL", 1): ConnectionError("provider down"),
        ("ticker:AAPL", 2): StepResult(content="Waiting for the analyst"),
        ("ticker:AAPL", 3): StepResult(tool_calls=calls(PROPOSE)),
        "technical_analyst": [StepResult(content="Uptrend")],
        ("portfolio_manager", 0): StepResult(tool_calls=calls(DEFER)),
    }
    office = build_test_office(backend=ScriptedBackend(script), sleep_fn=lambda _: None)
    assert office.deliver(task()) == "deferred"

    # The model sees its own request and the tool's result, so it does not write to the analyst again.
    retried = office.backend.calls_for_agent("ticker:AAPL")[2].chat_context
    assert [m.role for m in retried][-2:] == ["assistant", "tool"]


def test_the_daily_budget_stops_a_run_between_two_replies():
    settings = OfficeSettings()
    settings.agents["ticker_agent"].daily_budget = 1.0
    office = build_test_office(settings=settings, sleep_fn=lambda _: None)

    def script(agent, context, tools, turn):
        # The registry writes in the background: here the cost of the reply is recorded at once.
        office.db.log_llm_call(agent="ticker:AAPL", model="m", tokens_in=1, tokens_out=1, cost=2.0,
                               duration_ms=1, ts=office.get_now_iso())
        return StepResult(tool_calls=calls(write_to("technical_analyst")), done=False)

    office.backend = ScriptedBackend(script)
    assert office.deliver(task()) == "auto_deferred"
    assert len(office.backend.calls_for_agent("ticker:AAPL")) == 1
    assert any("Daily budget" in item["text"] for item in office.db.list_inbox())


@needs_pi
def test_a_cycle_cut_by_a_stop_resumes_at_the_next_start(tmp_path):
    db = OfficeDB(tmp_path / "office.db")
    with FakeLlmServer([20.0]) as server:
        office = pi_runtime(db, server).office
        cycle_id = office.deliver(task(), wait=False)
        future = office._running_futures[cycle_id]
        while not server.requests:
            assert not future.done()
            time.sleep(0.02)
        office.stop()
        future.result(timeout=5)

    assert db.get_cycle(cycle_id)["status"] == "open"
    assert db.get_agent("ticker:AAPL")["status"] == "idle"
    recovery = build_test_office(db=db).reconcile_open_cycles()
    assert len(recovery) == 1




def test_the_market_analyst_reads_tool_results_and_its_cost_is_recorded():
    office = build_test_office(sleep_fn=lambda _: None)
    office.registry = RegistryWriter(office.db)
    office.db.add_watchlist("AAPL")
    office.db.add_watchlist("MA")
    seen = []

    def script(agent, context, tools, turn):
        seen.append([m.role for m in context])
        if turn == 0:
            return StepResult(tool_calls=calls({"id": "w", "name": "watchlist_get", "args": {}}), done=False,
                              usage=Usage(prompt_tokens=9, completion_tokens=1, cost=0.5))
        message = {"to_agent": "portfolio_manager", "ticker_or_theme": "Macro", "text": "Good news for AAPL"}
        return StepResult(tool_calls=calls({"id": "s", "name": "send_message", "args": message}))

    office.backend = ScriptedBackend(script)
    office.deliver(task("market_analyst", "Macro"))
    office.registry.close()

    assert seen[1][-2:] == ["assistant", "tool"]
    assert office.db.connection.execute("SELECT SUM(cost) FROM llm_calls").fetchone()[0] == 0.5
    woken = office.db.connection.execute("SELECT chat FROM scheduled_tasks WHERE source = 'market_message'")
    assert [row["chat"] for row in woken] == ["AAPL"]  # not MA, although "Macro" contains it


def test_an_unknown_harness_is_refused_with_a_clear_message():
    with pytest.raises(ValueError, match="Unknown agent_harness 'pie'.*'pi'"):
        _build_harness("pie", {}, OfficeDB(":memory:"))
