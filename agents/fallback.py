"""Per-agent LLM backend routing and fallback to secondary endpoints when the primary fails transiently."""
# Luca, to do in #78: remove this feature and keep an issue for a simpler future version.

from __future__ import annotations

import json
import logging
from collections.abc import Mapping, Sequence

from agents.backend import (
    AgentBackend,
    AgentSpec,
    ChatMessage,
    NonTransientBackendError,
    OpenAICompatibleBackend,
    StepResult,
    ToolSpec,
    TransientBackendError,
)

logger = logging.getLogger(__name__)


_FALLBACK_STATUSES = ("HTTP 401", "HTTP 402", "HTTP 403", "HTTP 404", "HTTP 429")


class RoutingBackend(AgentBackend):
    """Routes step() calls to an agent-specific backend based on office settings."""

    # Luca asks: what is the purpose of this class?
    # Each agent can have its own API key, so there is one backend per agent. The Office knows a single
    # backend: this one, which looks at the agent's name and passes the call to the right one.

    def __init__(
        self,
        backends: dict[str, AgentBackend],
        default_backend: AgentBackend,
    ) -> None:
        self.backends = backends
        self.default_backend = default_backend

    def step(
        self,
        agent: AgentSpec,
        chat_context: list[ChatMessage],
        tools: Sequence[ToolSpec],
    ) -> StepResult:
        backend = self.backends.get(agent.name, self.default_backend)
        return backend.step(agent, chat_context, tools)


def _worth_falling_back(exc: Exception) -> bool:
    """Provider-side failures (credit, auth, rate limit, outage) move to the next endpoint.

    A 400 is a malformed request (our bug): another provider would not fix it.
    """

    if isinstance(exc, TransientBackendError):
        return True
    return isinstance(exc, NonTransientBackendError) and any(s in str(exc) for s in _FALLBACK_STATUSES)


class FallbackBackend(AgentBackend):
    """Tries the account's other LLM endpoints, in order, when the default one fails."""

    def __init__(self, primary: AgentBackend, fallbacks: Sequence[tuple[str, str, AgentBackend]]) -> None:
        self.primary = primary
        self.fallbacks = list(fallbacks)  # (base_url, model, backend)

    def step(
        self,
        agent: AgentSpec,
        chat_context: list[ChatMessage],
        tools: Sequence[ToolSpec],
    ) -> StepResult:
        try:
            return self.primary.step(agent, chat_context, tools)
        except Exception as exc:
            if not self.fallbacks or not _worth_falling_back(exc):
                raise
            last: Exception = exc
        for base_url, model, backend in self.fallbacks:
            spec = agent.model_copy(update={"endpoint": base_url, "model": model or agent.model})
            try:
                result = backend.step(spec, chat_context, tools)
                logger.info("LLM fallback: %s answered with %s", agent.name, spec.model)
                return result
            except Exception as exc:
                if not _worth_falling_back(exc):
                    raise
                last = exc
        raise last


def _llm_fallbacks(env_map: Mapping[str, str]) -> list[tuple[str, str, AgentBackend]]:
    try:
        items = json.loads(env_map.get("LLM_FALLBACKS") or "[]")
    except ValueError:
        return []
    return [
        (str(i["base_url"]), str(i.get("model") or ""), OpenAICompatibleBackend(api_key=i.get("api_key") or None))
        for i in items
        if isinstance(i, dict) and i.get("base_url")
    ]
