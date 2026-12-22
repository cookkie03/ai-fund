"""Data shared by the agents, their tools and the harness: agent, tool, chat message, token usage."""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class ToolCall(BaseModel):
    """A tool call requested by an LLM."""

    id: str
    name: str
    args: dict[str, Any] = Field(default_factory=dict)


class ToolSpec(BaseModel):
    """Specification of an agent tool."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    name: str
    description: str
    input_model: type[BaseModel]
    fn: Callable[..., Any]

    # Luca asks: what is the purpose of this function?
    # The model only writes the tool's name and arguments, as text. This checks the arguments against
    # input_model (right names, right types) and only then calls the Python function that does the work.
    def execute(self, tool_call: ToolCall) -> Any:
        """Validate input arguments against input_model and execute fn."""
        return self.fn(**self.input_model.model_validate(tool_call.args).model_dump())


# Luca asks: why is "name, role, model, endpoint, effort, API key" repeated so many times?
# AgentConfig (config/office_settings.py) is what you choose in Settings, where the model can be "default".
# AgentSpec is the same agent ready to run: real model, real endpoint, prompt loaded.
class AgentSpec(BaseModel):
    """Specification and runtime configuration of an agent."""

    name: str
    role: str
    model: str
    endpoint: str
    effort: str = "medium"  # the harness picks the closest level the provider declares
    api_key_env: str = "LLM_API_KEY"
    system_prompt: str = ""
    prompt_hash: str = ""

    def model_post_init(self, __context: Any) -> None:
        if not self.prompt_hash and self.system_prompt:
            self.prompt_hash = hashlib.sha256(self.system_prompt.encode("utf-8")).hexdigest()


class ChatMessage(BaseModel):
    """Single message in an agent's chat context."""

    role: Literal["system", "user", "assistant", "tool"]
    content: str | None = None
    name: str | None = None
    tool_call_id: str | None = None
    tool_calls: list[ToolCall] | None = None


class Usage(BaseModel):
    """Token usage returned for accounting and registry only."""

    prompt_tokens: int = 0
    completion_tokens: int = 0
    cost: float | None = None  # None: the provider did not report it
