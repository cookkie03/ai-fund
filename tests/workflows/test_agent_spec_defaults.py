"""Agents left on "Default" run with the account's own LLM endpoint, model and prompt."""

from datetime import UTC, datetime

import pytest

from agents.backend import StepResult
from agents.fake_backend import ScriptedBackend
from bootstrap import build_agent_spec, build_test_office
from config.office_settings import OfficeSettings
from scheduling.tasks import ScheduledTask, TaskSource
from storage.office_db import OfficeDB


@pytest.mark.parametrize(
    ("agent", "chat", "called"),
    [("portfolio_manager", "AAPL", "ticker:AAPL"), ("market_analyst", "Macro", "market_analyst")],
)
def test_default_model_and_endpoint_come_from_the_account(agent, chat, called):
    # The name "ticker:" in the script tells the test office that the ticker agent leads the cycle.
    backend = ScriptedBackend(lambda spec, ctx, tools: StepResult(content="ticker: ok"))
    office = build_test_office(backend=backend, sleep_fn=lambda _: None)
    office.llm_env = {"LLM_BASE_URL": "https://llm.example/v1", "LLM_MODEL": "account-model"}

    office.deliver(ScheduledTask(agent=agent, chat=chat, when=datetime.now(UTC),
                                 source=TaskSource.MANUAL, reason="check"))

    spec = backend.calls_for_agent(called)[0].agent
    assert (spec.model, spec.endpoint) == ("account-model", "https://llm.example/v1")
    assert spec.system_prompt


def test_a_prompt_edited_in_the_cockpit_wins_over_the_file():
    db = OfficeDB(":memory:")
    db.insert_prompt_version("bridge", "luca", "test", "Edited prompt")
    assert build_agent_spec("bridge", OfficeSettings(), {}, db).system_prompt == "Edited prompt"
