"""Tests for the agent, tool and chat data types and for the scripted harness."""

from __future__ import annotations

import inspect
from typing import Any

import pytest
from pydantic import BaseModel, Field, ValidationError

from agents.backend import AgentSpec, ChatMessage, ToolCall, ToolSpec
from agents.fake_backend import ScriptedBackend, StepResult
from agents.harness import AgentHarness
from agents.pi_harness import PiHarness


class DummyArgs(BaseModel):
    query: str
    limit: int = Field(default=5)


# -----------------------------------------------------------------------------
# 2. AgentSpec tests
# -----------------------------------------------------------------------------


def test_agent_spec_prompt_hash_auto_generation() -> None:
    agent = AgentSpec(
        name="risk_analyst",
        role="Risk Analyst",
        model="my-combo",
        endpoint="http://localhost:8000/v1",
        effort="medium",
        system_prompt="You are the Risk Analyst.",
    )
    assert agent.prompt_hash != ""
    assert len(agent.prompt_hash) == 64  # sha256 hex string


def test_agent_spec_explicit_prompt_hash_preserved() -> None:
    agent = AgentSpec(
        name="pm",
        role="Portfolio Manager",
        model="my-combo",
        endpoint="http://localhost:8000/v1",
        system_prompt="Prompt text",
        prompt_hash="custom_hash_123",
    )
    assert agent.prompt_hash == "custom_hash_123"


# -----------------------------------------------------------------------------
# 3. ToolSpec & ToolCall tests
# -----------------------------------------------------------------------------


def test_tool_spec_execution() -> None:
    executed_with: dict[str, Any] = {}

    def dummy_fn(query: str, limit: int = 5) -> str:
        executed_with["query"] = query
        executed_with["limit"] = limit
        return f"result: {query} (limit={limit})"

    tool = ToolSpec(
        name="search",
        description="Search news",
        input_model=DummyArgs,
        fn=dummy_fn,
    )

    tc = ToolCall(id="call_1", name="search", args={"query": "AAPL earnings", "limit": 10})
    result = tool.execute(tc)

    assert result == "result: AAPL earnings (limit=10)"
    assert executed_with == {"query": "AAPL earnings", "limit": 10}


def test_tool_spec_validation_error() -> None:
    tool = ToolSpec(
        name="search",
        description="Search news",
        input_model=DummyArgs,
        fn=lambda query, limit=5: query,
    )
    # Missing required query field
    tc = ToolCall(id="call_1", name="search", args={"limit": 10})
    with pytest.raises(ValidationError):
        tool.execute(tc)


# -----------------------------------------------------------------------------
# 4. ScriptedBackend tests
# -----------------------------------------------------------------------------


def test_scripted_backend_mapping_and_recording() -> None:
    agent = AgentSpec(
        name="pm",
        role="Portfolio Manager",
        model="test-model",
        endpoint="http://fake",
    )
    res_0 = StepResult(
        tool_calls=[ToolCall(id="1", name="search", args={"query": "test"})],
        done=False,
    )
    res_1 = StepResult(
        content="Final decision: accept",
        done=True,
    )

    script = {
        ("pm", 0): res_0,
        ("pm", 1): res_1,
    }
    backend = ScriptedBackend(script)

    chat = [ChatMessage(role="user", content="Analyze ticker AAPL")]
    step_0 = backend.step(agent, chat, [])
    assert step_0 == res_0
    assert not step_0.done

    chat.append(ChatMessage(role="assistant", tool_calls=step_0.tool_calls))
    chat.append(ChatMessage(role="tool", tool_call_id="1", content="results"))

    step_1 = backend.step(agent, chat, [])
    assert step_1 == res_1
    assert step_1.done

    # Assert recorded calls
    assert len(backend.calls) == 2
    assert backend.calls[0].turn_index == 0
    assert backend.calls[1].turn_index == 1
    assert backend.calls[0].agent.name == "pm"
    assert len(backend.calls_for_agent("pm")) == 2
    assert len(backend.calls_for_agent("other")) == 0

    backend.reset()
    assert len(backend.calls) == 0


def test_scripted_backend_callable_and_exceptions() -> None:
    agent = AgentSpec(name="analyst", role="Analyst", model="test", endpoint="http://fake")

    def dynamic_script(ag: AgentSpec, ctx: list[ChatMessage], tools: Any, turn: int) -> StepResult:
        if turn == 0:
            return StepResult(content=f"Hello turn {turn}", done=True)
        raise RuntimeError("Forced engine crash")

    backend = ScriptedBackend(dynamic_script)
    res = backend.step(agent, [], [])
    assert res.content == "Hello turn 0"

    with pytest.raises(RuntimeError, match="Forced engine crash"):
        backend.step(agent, [], [])


def test_scripted_backend_missing_turn_raises_key_error() -> None:
    agent = AgentSpec(name="pm", role="PM", model="m", endpoint="e")
    backend = ScriptedBackend({})
    with pytest.raises(KeyError, match="pm"):
        backend.step(agent, [], [])


@pytest.mark.parametrize("harness", [PiHarness, ScriptedBackend])
def test_every_harness_offers_the_same_contract(harness) -> None:
    for method in ("run", "close"):
        contract = inspect.signature(getattr(AgentHarness, method)).parameters
        offered = inspect.signature(getattr(harness, method)).parameters
        assert [(p.name, p.kind) for p in offered.values()] == [(p.name, p.kind) for p in contract.values()]


def test_a_tool_that_fails_inside_runs_once() -> None:
    """Regression: a TypeError raised by the tool itself used to run it a second time."""
    runs = []

    def broken(**args: Any) -> None:
        runs.append(args)
        raise TypeError("inside the tool")

    tool = ToolSpec(name="t", description="", input_model=DummyArgs, fn=broken)
    with pytest.raises(TypeError, match="inside the tool"):
        tool.execute(ToolCall(id="1", name="t", args={"query": "x"}))
    assert len(runs) == 1
