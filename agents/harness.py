"""The contract between AI Fund and the program that runs an agent (today only Pi)."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Protocol

from pydantic import BaseModel, Field

from agents.backend import AgentSpec, ChatMessage, ToolCall, ToolSpec, Usage

# Longest tool result sent back to the model: a huge one would fill its context.
MAX_TOOL_RESULT_CHARS = 20_000


class ModelReply(BaseModel):
    """One answer of the model: text, requested tools and tokens used."""

    content: str = ""
    tool_calls: list[ToolCall] = Field(default_factory=list)
    usage: Usage = Field(default_factory=Usage)
    duration_ms: int = 0


class RunResult(BaseModel):
    """How a run ended."""

    run_id: str
    content: str = ""  # text of the last reply
    finished: bool = True  # False when AI Fund stopped the agent while it was still asking for tools
    messages: list[ChatMessage] = Field(default_factory=list)  # what the run added to the chat


class HarnessError(Exception):
    """The run failed. ``messages`` is the work already done: add it to the chat to resume from there."""

    def __init__(self, text: str, messages: Sequence[ChatMessage] = ()) -> None:
        super().__init__(text)
        self.messages = list(messages)


class ProviderError(HarnessError):
    """The LLM provider refused or failed the request; ``status`` is its HTTP status, if any."""

    def __init__(self, text: str, messages: Sequence[ChatMessage] = (), status: int | None = None) -> None:
        super().__init__(text, messages)
        self.status = status


class RunCancelled(HarnessError):
    """AI Fund cancelled the run: do not retry it."""


class AgentHarness(Protocol):
    """Runs an agent until it stops asking for tools. A second harness only has to offer these two methods."""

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
        """Run the agent. All callbacks run in the caller's thread, one at a time.

        ``run_tool`` executes a tool and returns the text for the model. ``keep_going`` is asked after
        the tools of a reply: False stops the run before the next model call. ``labels`` say where the run
        belongs (cycle, ticker, conversation) and are recorded with it.
        """
        ...

    def close(self) -> None:
        """Cancel every run in progress and refuse new ones."""
        ...


def execute_tool(tools: Sequence[ToolSpec], call: ToolCall) -> str:
    """Run the requested tool and return its result, or its error, as text for the model."""
    tool = next((t for t in tools if t.name == call.name), None)
    if tool is None:
        return f"Error: unknown tool '{call.name}'"
    try:
        return json.dumps(tool.execute(call), default=str)[:MAX_TOOL_RESULT_CHARS]
    except Exception as exc:  # noqa: BLE001 — the model must read the error and correct itself
        return f"Error: {exc}"
