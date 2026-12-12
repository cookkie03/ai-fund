"""The account's other LLM endpoints take over when the default one fails."""
from __future__ import annotations

import pytest

from agents.backend import AgentSpec, NonTransientBackendError, StepResult, TransientBackendError
from agents.fallback import FallbackBackend, _llm_fallbacks


class _Backend:
    def __init__(self, result=None, error=None):
        self.result, self.error, self.seen = result, error, []

    def step(self, agent, context, tools):
        self.seen.append(agent)
        if self.error:
            raise self.error
        return self.result


def _spec():
    return AgentSpec(name="portfolio_manager", role="pm", model="primary/model", endpoint="https://a/v1")


@pytest.mark.parametrize("error", [
    NonTransientBackendError("Non-transient HTTP 402 from https://a: credits"),
    NonTransientBackendError("Non-transient HTTP 429 from https://a"),
    TransientBackendError("HTTP 503 after 3 attempts"),
])
def test_provider_failures_move_to_the_next_endpoint(error):
    fallback = _Backend(result=StepResult(content="ok", done=True))
    backend = FallbackBackend(_Backend(error=error), [("https://b/v1", "other/model", fallback)])

    assert backend.step(_spec(), [], []).content == "ok"
    assert fallback.seen[0].endpoint == "https://b/v1"
    assert fallback.seen[0].model == "other/model"


def test_bad_request_is_not_retried_elsewhere():
    fallback = _Backend(result=StepResult(content="ok", done=True))
    backend = FallbackBackend(
        _Backend(error=NonTransientBackendError("Non-transient HTTP 400 from https://a")),
        [("https://b/v1", "m", fallback)],
    )
    with pytest.raises(NonTransientBackendError):
        backend.step(_spec(), [], [])
    assert not fallback.seen


def test_all_endpoints_failing_raises_the_last_error():
    backend = FallbackBackend(
        _Backend(error=TransientBackendError("first")),
        [("https://b/v1", "m", _Backend(error=TransientBackendError("second")))],
    )
    with pytest.raises(TransientBackendError, match="second"):
        backend.step(_spec(), [], [])


def test_fallbacks_are_read_from_the_account_env():
    env = {"LLM_FALLBACKS": '[{"name": "x", "base_url": "https://b/v1", "model": "m", "api_key": "k"}]'}
    [(url, model, _)] = _llm_fallbacks(env)
    assert (url, model) == ("https://b/v1", "m")
    assert _llm_fallbacks({}) == []
