"""PiHarness end to end: the real Pi process against a fake OpenAI-compatible server."""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
from pydantic import BaseModel

import agents.pi_harness as pi_harness
from agents.backend import AgentSpec, ChatMessage, ToolCall, ToolSpec
from agents.harness import HarnessError, ProviderError, RunCancelled, execute_tool
from agents.pi_harness import PI_DIR, PiHarness
from bootstrap import build_test_office
from tests.agents.fake_llm_server import FakeLlmServer

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None or not (PI_DIR / "node_modules").is_dir(),
    reason="Pi is not installed (npm ci --ignore-scripts in agents/pi)",
)

KEY = "sk-account-one"


class AddArgs(BaseModel):
    a: int
    b: int


ADD = ToolSpec(name="add", description="Add two numbers", input_model=AddArgs, fn=lambda a, b: {"sum": a + b})
ASK_ADD = {"content": "Let me add", "tool_calls": [{"id": "c1", "name": "add", "args": {"a": 2, "b": 3}}],
           "usage": {"prompt_tokens": 100, "completion_tokens": 7, "cost": 0.002}}


@pytest.fixture(autouse=True)
def processes(monkeypatch):
    """Record the Pi processes started and check that none survives the test."""
    started: list[subprocess.Popen] = []

    class RecordingPopen(subprocess.Popen):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            started.append(self)

    monkeypatch.setattr(pi_harness.subprocess, "Popen", RecordingPopen)
    yield started
    assert all(process.returncode is not None for process in started), "a Pi process is still alive"


def spec(server, **changes) -> AgentSpec:
    return AgentSpec(name="risk_analyst", role="risk_analyst", model="fake", endpoint=server.url,
                     effort="low", system_prompt="You add numbers.", **changes)


def run(server, harness=None, tools=(ADD,), messages=None, **options):
    harness = harness or PiHarness({"LLM_API_KEY": KEY})
    options.setdefault("run_tool", lambda call: execute_tool(tools, call))
    options.setdefault("max_replies", 5)
    return harness.run(spec(server), messages or [ChatMessage(role="user", content="2+3?", name="luca")],
                       tools, **options)


def test_agent_uses_a_tool_and_answers():
    replies = []
    with FakeLlmServer([ASK_ADD, {"content": "It is 5"}]) as server:
        result = run(server, on_reply=replies.append)

    assert (result.content, result.finished) == ("It is 5", True)
    assert [m.role for m in result.messages] == ["assistant", "tool", "assistant"]
    assert (replies[0].usage.prompt_tokens, replies[0].usage.completion_tokens, replies[0].usage.cost) == (100, 7, 0.002)
    assert replies[1].usage.cost is None  # not reported is not zero

    first, second = server.requests
    assert first["model"] == "fake"
    assert first["reasoning_effort"] == "low"
    assert not {"max_tokens", "max_completion_tokens"} & first.keys()  # no invented limit on the answer
    assert first["messages"] == [{"role": "system", "content": "You add numbers."},
                                 {"role": "user", "content": "[luca] 2+3?"}]
    assert [t["function"]["name"] for t in first["tools"]] == ["add"]  # and no shell or file tool
    assert json.loads(second["messages"][-1]["content"]) == {"sum": 5}
    assert server.headers[0]["authorization"] == f"Bearer {KEY}"


def test_an_office_agent_records_its_coefficients():
    """One real AI Fund agent with its real tools: Python validates, runs and logs the tool."""
    office = build_test_office()
    office.db.connection.execute("INSERT INTO securities (symbol, name) VALUES ('AAPL', 'Apple')")
    tools = office.get_env().tools_for("risk_analyst", chat_id=1)
    call = {"id": "c", "name": "set_coefficients", "args": {"ticker": "AAPL", "k_entry": 0.5, "risk_fraction": 0.003}}
    with FakeLlmServer([{"tool_calls": [call]}, {"content": "Done"}]) as server:
        assert run(server, tools=tools).content == "Done"
    row = office.db.connection.execute("SELECT agent, tool, error FROM tool_calls").fetchone()
    assert tuple(row) == ("risk_analyst", "set_coefficients", None)
    assert {t["function"]["name"] for t in server.requests[0]["tools"]} == {t.name for t in tools}


def test_unknown_tool_and_invalid_arguments_never_reach_python():
    executed = []
    bad = {"tool_calls": [{"id": "x", "name": "bash", "args": {"command": "ls"}},
                          {"id": "y", "name": "add", "args": {"a": "two"}}]}
    with FakeLlmServer([bad, {"content": "sorry"}]) as server:
        result = run(server, run_tool=lambda call: executed.append(call) or "")
    assert executed == []
    assert "bash" in result.messages[1].content
    assert "Validation failed" in result.messages[2].content


def test_ai_fund_stops_the_run_between_replies():
    with FakeLlmServer([ASK_ADD, ASK_ADD, ASK_ADD]) as server:
        assert run(server, keep_going=lambda: False).finished is False
        assert len(server.requests) == 1
        run(server, max_replies=2)
        assert len(server.requests) == 3


def test_effort_is_the_closest_level_the_provider_declares():
    with FakeLlmServer([{"content": "ok"}], efforts=["high", "medium"]) as server:
        run(server)  # the agent is configured with "low"
    assert server.requests[0]["reasoning_effort"] == "medium"


def test_every_run_is_recorded_once():
    runs = []
    harness = PiHarness({"LLM_API_KEY": KEY}, on_run=runs.append)
    with FakeLlmServer([ASK_ADD, {"content": "5"}, 401]) as server:
        run(server, harness, labels={"cycle_id": 7})
        with pytest.raises(ProviderError):
            run(server, harness, labels={"cycle_id": 8})
    good, bad = runs
    assert (good["cycle_id"], good["status"], good["error"], good["replies"]) == (7, "ok", None, 2)
    assert (good["prompt_tokens"], good["completion_tokens"], good["cost"]) == (110, 12, 0.002)
    assert (good["harness"], good["harness_version"]) == ("pi", "1.8.0")
    assert (bad["cycle_id"], bad["status"]) == (8, "ProviderError")
    assert "401" in bad["error"]
    assert good["run_id"] != bad["run_id"]
    assert KEY not in json.dumps(runs)


def test_an_agent_without_endpoint_says_what_to_do():
    agent = AgentSpec(name="pm", role="pm", model="m", endpoint="")
    with pytest.raises(HarnessError, match="choose them in Settings"):
        PiHarness({}).run(agent, [], [], run_tool=str, max_replies=1)


def test_temporary_provider_errors_are_retried():
    with FakeLlmServer([503, 429, {"content": "ok"}]) as server:
        assert run(server).content == "ok"


def test_provider_refusal_is_a_provider_error_without_the_key():
    with FakeLlmServer([401]) as server, pytest.raises(ProviderError) as caught:
        run(server)
    assert caught.value.status == 401
    assert KEY not in str(caught.value)


def test_a_slow_provider_hits_the_time_limit():
    harness = PiHarness({}, reply_timeout=1.0)
    with FakeLlmServer([5.0]) as server, pytest.raises(HarnessError, match="in time"):
        run(server, harness)


@pytest.mark.parametrize("stop_with", ["cancel", "close"])
def test_cancel_stops_a_run_waiting_for_the_model(stop_with):
    harness, cancel = PiHarness({}), threading.Event()
    threading.Timer(0.5, cancel.set if stop_with == "cancel" else harness.close).start()
    started = time.monotonic()
    with FakeLlmServer([10.0]) as server, pytest.raises(RunCancelled):
        run(server, harness, cancel=cancel)
    assert time.monotonic() - started < 3


def test_a_killed_process_can_be_resumed_without_repeating_tools(processes):
    executed: list[ToolCall] = []

    def run_tool_then_die(call: ToolCall) -> str:
        executed.append(call)
        processes[0].send_signal(signal.SIGKILL)
        return execute_tool([ADD], call)

    question = [ChatMessage(role="user", content="2+3?")]
    with FakeLlmServer([ASK_ADD, {"content": "It is 5"}]) as server:
        with pytest.raises(HarnessError, match="exit code -9") as caught:
            run(server, messages=question, run_tool=run_tool_then_die)
        result = run(server, messages=question + caught.value.messages, run_tool=run_tool_then_die)

    assert result.content == "It is 5"
    assert len(executed) == 1
    assert json.loads(server.requests[1]["messages"][-1]["content"]) == {"sum": 5}


def test_pi_dies_when_ai_fund_is_killed(tmp_path):
    """No orphan: the pipe closes with Python, even on SIGKILL."""
    pid_file = tmp_path / "pid"
    code = (
        "import sys, pathlib, agents.pi_harness as h\n"
        "from agents.backend import AgentSpec\n"
        "send = h._PiProcess.send\n"
        "def spy(self, m): pathlib.Path(sys.argv[2]).write_text(str(self._process.pid)); send(self, m)\n"
        "h._PiProcess.send = spy\n"
        "h.PiHarness({}).run(AgentSpec(name='a', role='a', model='m', endpoint=sys.argv[1]), [], [],"
        " run_tool=str, max_replies=1)\n"
    )
    with FakeLlmServer([10.0]) as server:
        parent = subprocess.Popen([sys.executable, "-c", code, server.url, str(pid_file)],
                                  cwd=Path(__file__).parents[2])
        while not server.requests:
            assert parent.poll() is None
            time.sleep(0.05)
        pid = int(pid_file.read_text())
        parent.kill()
        parent.wait()
        for _ in range(100):
            if not _alive(pid):
                break
            time.sleep(0.05)
        assert not _alive(pid)


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # In a container without an init process a dead orphan stays as a zombie ("Z").
    return "State:\tZ" not in Path(f"/proc/{pid}/status").read_text()


def test_pi_cannot_read_files_start_programs_or_see_secrets(tmp_path, monkeypatch):
    """The sandbox of the Node process, checked with the same command line as a real run."""
    monkeypatch.setenv("ALPACA_SECRET_KEY", "broker-secret")
    real = subprocess.Popen
    probe = (
        "import fs from 'node:fs'; import cp from 'node:child_process';"
        "const t = (f) => { try { f(); return 'allowed'; } catch (e) { return e.code; } };"
        "console.log(JSON.stringify({read: t(() => fs.readFileSync('/etc/passwd')),"
        " write: t(() => fs.writeFileSync('x', 'x')), shell: t(() => cp.execSync('ls')),"
        " secret: process.env.ALPACA_SECRET_KEY ?? null}))"
    )

    def start_probe(command, **options):
        return real([*command[:-1], "--input-type=module", "-e", probe], **options)

    monkeypatch.setattr(pi_harness.subprocess, "Popen", start_probe)
    with pi_harness._PiProcess() as pi:
        seen = pi.read(time.monotonic() + 10, [])
    denied = "ERR_ACCESS_DENIED"
    assert seen == {"read": denied, "write": denied, "shell": denied, "secret": None}


def test_two_accounts_at_once_do_not_mix():
    with FakeLlmServer([{"content": "one"}]) as first, FakeLlmServer([{"content": "two"}]) as second:
        results = {}
        threads = [
            threading.Thread(target=lambda s=s, k=k: results.update({k: run(s, PiHarness({"LLM_API_KEY": k}),
                             messages=[ChatMessage(role="user", content=f"I am {k}")])}))
            for s, k in ((first, "key-1"), (second, "key-2"))
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
    assert (results["key-1"].content, results["key-2"].content) == ("one", "two")
    assert "key-2" not in json.dumps([first.requests, first.headers])
    assert "key-1" not in json.dumps([second.requests, second.headers])
