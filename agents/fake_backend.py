"""Fake harness for tests and the development cockpit: replies written in advance instead of a model."""

# Luca asks: is this still useful now that Pi runs the agents, or can we delete it?
# Useful: it plays the part of the model with answers written in advance, so the tests of the Office and the
# development cockpit run in seconds, offline and at no cost. Nothing in production uses it.

from __future__ import annotations

import threading
import uuid
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel, Field

from agents.backend import AgentSpec, ChatMessage, ToolCall, ToolSpec, Usage
from agents.harness import HarnessError, ModelReply, RunCancelled, RunResult


class StepResult(BaseModel):
    """One scripted reply of the model; ``done`` ends the run after its tools."""

    tool_calls: list[ToolCall] = Field(default_factory=list)
    content: str | None = None
    done: bool = True
    usage: Usage | None = None


@dataclass(frozen=True)
class RecordedCall:
    """Record of a single step invocation."""

    agent: AgentSpec
    chat_context: list[ChatMessage]
    tools: Sequence[ToolSpec]
    turn_index: int


class _ScriptedHarness:
    """Plays the replies of ``step`` as a harness would: runs the tools and feeds the results back."""

    def run(
        self,
        agent: AgentSpec,
        messages: Sequence[ChatMessage],
        tools: Sequence[ToolSpec],
        *,
        run_tool: Callable[[ToolCall], str],
        max_replies: int,
        on_reply: Callable[[ModelReply], None] | None = None,
        keep_going: Callable[[], bool] | None = None,
        cancel: threading.Event | None = None,
        labels: Mapping[str, Any] | None = None,
    ) -> RunResult:
        """See ``AgentHarness.run``."""
        added: list[ChatMessage] = []
        for number in range(1, max_replies + 1):
            if cancel is not None and cancel.is_set():
                raise RunCancelled("Run cancelled", added)
            try:
                step = self.step(agent, [*messages, *added], tools)
            except Exception as exc:
                raise HarnessError(str(exc), added) from exc
            content = step.content or ""
            if on_reply is not None:
                on_reply(ModelReply(content=content, tool_calls=step.tool_calls, usage=step.usage or Usage()))
            added.append(ChatMessage(role="assistant", content=content, tool_calls=step.tool_calls or None))
            for call in step.tool_calls:
                added.append(ChatMessage(role="tool", name=call.name, tool_call_id=call.id, content=run_tool(call)))
            if step.done or not step.tool_calls or number == max_replies:
                break
            if keep_going is not None and not keep_going():
                break
        return RunResult(run_id=uuid.uuid4().hex, content=content, finished=not step.tool_calls, messages=added)

    def close(self) -> None:
        """Nothing to stop."""


ScriptType = (
    Mapping[tuple[str, int], StepResult | Exception]
    | Mapping[str, list[StepResult | Exception]]
    | Callable[..., StepResult | Exception]
)


class ScriptedBackend(_ScriptedHarness):
    """Deterministic fake backend for engine testing.

    Accepts a script mapping (agent_name, turn_index) -> StepResult, or an
    agent_name -> list[StepResult] sequence, or a callable.
    Records every call received for assertions.
    """

    def __init__(self, script: ScriptType) -> None:
        self.script = script
        self.calls: list[RecordedCall] = []
        self._turn_counts: dict[str, int] = defaultdict(int)

    @property
    def has_ticker_agent(self) -> bool:
        """Whether the script mentions a ticker agent; without one the PM leads the cycle."""
        if isinstance(self.script, Mapping):
            names = [key[0] if isinstance(key, tuple) else key for key in self.script]
            return any(name == "ticker_agent" or name.startswith("ticker:") for name in names)
        code = getattr(self.script, "__code__", None)
        return any("ticker:" in str(c) or "ticker_agent" in str(c) for c in (code.co_consts if code else ()))

    def step(
        self,
        agent: AgentSpec,
        chat_context: list[ChatMessage],
        tools: Sequence[ToolSpec],
    ) -> StepResult:
        turn = self._turn_counts[agent.name]
        self._turn_counts[agent.name] += 1

        self.calls.append(
            RecordedCall(
                agent=agent,
                chat_context=list(chat_context),
                tools=tools,
                turn_index=turn,
            )
        )

        result: StepResult | Exception
        if callable(self.script):
            try:
                result = self.script(agent, chat_context, tools, turn)
            except TypeError:
                result = self.script(agent, chat_context, tools)
        elif isinstance(self.script, Mapping):
            key = (agent.name, turn)
            if key in self.script:
                result = self.script[key]
            elif agent.name in self.script:
                agent_turns = self.script[agent.name]
                if isinstance(agent_turns, (list, tuple)) and turn < len(agent_turns):
                    result = agent_turns[turn]
                else:
                    raise KeyError(
                        f"ScriptedBackend: agent '{agent.name}' exceeded scripted turns "
                        f"(turn={turn})"
                    )
            else:
                raise KeyError(
                    f"ScriptedBackend: no scripted response for agent '{agent.name}' at turn {turn}"
                )
        elif isinstance(self.script, (list, tuple)):
            if turn < len(self.script):
                result = self.script[turn]
            else:
                result = StepResult(content="OK", done=True)
        else:
            raise TypeError(f"ScriptedBackend: unsupported script type {type(self.script)}")

        if isinstance(result, Exception):
            raise result

        return result

    def reset(self) -> None:
        """Clear recorded calls and reset turn counters."""
        self.calls.clear()
        self._turn_counts.clear()

    def calls_for_agent(self, agent_name: str) -> list[RecordedCall]:
        """Return calls recorded for a specific agent."""
        return [c for c in self.calls if c.agent.name == agent_name]


class ScriptedBridgeBackend(_ScriptedHarness):
    """Deterministic scripted backend for the Bridge Agent in development and tests."""

    def __init__(self, fallback: ScriptedBackend | None = None) -> None:
        self.fallback = fallback
        self.calls: list[RecordedCall] = []
        self._turn_counts: dict[str, int] = defaultdict(int)

    def step(
        self,
        agent: AgentSpec,
        chat_context: list[ChatMessage],
        tools: Sequence[ToolSpec],
    ) -> StepResult:
        if agent.name != "bridge":
            if self.fallback:
                return self.fallback.step(agent, chat_context, tools)
            return StepResult(content="OK", done=True)

        turn = self._turn_counts[agent.name]
        self._turn_counts[agent.name] += 1
        self.calls.append(
            RecordedCall(
                agent=agent,
                chat_context=list(chat_context),
                tools=tools,
                turn_index=turn,
            )
        )

        last_user_msg = next((m.content for m in reversed(chat_context) if m.role == "user"), "")
        lower = last_user_msg.lower()

        # Post-execution commentary turn (only immediately following the execution/rejection notice)
        last_msg = chat_context[-1].content if chat_context else ""
        is_post_execution_turn = (
            "executed successfully" in last_msg or "rejected by" in last_msg
        )
        if is_post_execution_turn:
            return StepResult(
                content="I verified the market update. The operation was recorded regularly.",
                done=True,
                usage=Usage(prompt_tokens=250, completion_tokens=40, cost=0.01),
            )

        # Step 0: invoke tool
        last_user_idx = max(
            (i for i, m in enumerate(chat_context) if m.role == "user"), default=-1
        )
        has_tool_result = any(
            m.role == "tool"
            for m in chat_context[last_user_idx + 1:]
        )
        if not has_tool_result:
            if "close" in lower or "sell" in lower:
                target_ticker = "NVDA"
                for sym in (
                    "AAPL",
                    "GOOGL",
                    "META",
                    "MSFT",
                    "AMD",
                    "JPM",
                    "XOM",
                    "LLY",
                    "TSLA",
                    "NVDA",
                ):
                    if sym.lower() in lower:
                        target_ticker = sym
                        break
                return StepResult(
                    tool_calls=[
                        ToolCall(
                            id="tc-close-1",
                            name="propose_action",
                            args={
                                "command": "close_position",
                                "payload": {"ticker": target_ticker, "qty": 5},
                                "summary": f"Close 5 {target_ticker} shares at market",
                            },
                        )
                    ],
                    done=False,
                    usage=Usage(prompt_tokens=200, completion_tokens=50, cost=0.01),
                )
            if "ask " in lower or "message to" in lower or "relay" in lower:
                return StepResult(
                    tool_calls=[
                        ToolCall(
                            id="tc-msg-1",
                            name="message_agent",
                            args={
                                "agent": "technical_analyst",
                                "topic": "AMD",
                                "text": "Can you check the technical levels?",
                            },
                        )
                    ],
                    done=False,
                    usage=Usage(prompt_tokens=200, completion_tokens=50, cost=0.01),
                )
            if "watchlist" in lower:
                return StepResult(
                    tool_calls=[
                        ToolCall(
                            id="tc-watch-1",
                            name="add_watchlist",
                            args={"ticker": "TSLA", "note": "Flagged by Luca"},
                        )
                    ],
                    done=False,
                    usage=Usage(prompt_tokens=200, completion_tokens=50, cost=0.01),
                )
            # Default read tool
            return StepResult(
                tool_calls=[ToolCall(id="tc-read-1", name="read_portfolio", args={})],
                done=False,
                usage=Usage(prompt_tokens=200, completion_tokens=50, cost=0.01),
            )

        # Step 1: respond with content
        if "close" in lower or "sell" in lower:
            target_ticker = "NVDA"
            for sym in (
                "AAPL",
                "GOOGL",
                "META",
                "MSFT",
                "AMD",
                "JPM",
                "XOM",
                "LLY",
                "TSLA",
                "NVDA",
            ):
                if sym.lower() in lower:
                    target_ticker = sym
                    break
            content = (
                f"I reviewed the {target_ticker} position and prepared the proposal to close 5 shares at market. "
                "The action is recorded pending your explicit confirmation in the UI."
            )
        elif "ask " in lower or "message to" in lower or "relay" in lower:
            content = (
                "I forwarded the request to Technical Analyst on your behalf on the AMD chat. "
                "As soon as it responds, the summary will appear here."
            )
        elif "watchlist" in lower:
            content = "I added TSLA to the office watchlist as requested."
        else:
            content = "I checked the portfolio situation and ongoing operations. Everything is aligned."

        return StepResult(
            content=content,
            done=True,
            usage=Usage(prompt_tokens=300, completion_tokens=80, cost=0.015),
        )
