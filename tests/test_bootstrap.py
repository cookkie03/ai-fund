"""The real office wiring: the broker connection and the LLM each agent ends up calling."""

import pytest

from bootstrap import build_office
from workflows.cycle_context import CycleContextMixin

KEYS = {
    "ALPACA_API_KEY": "key",
    "ALPACA_SECRET_KEY": "secret",
    "ALPACA_TRADING_URL": "https://paper-api.alpaca.markets/v2",
}


@pytest.fixture
def env(tmp_path) -> dict[str, str]:
    return {
        **KEYS,
        "AI_FUND_DB": str(tmp_path / "office.db"),
        "LLM_MODEL": "account-model",
        "LLM_BASE_URL": "https://llm.example/v1",
    }


@pytest.mark.parametrize("missing", list(KEYS))
def test_office_does_not_start_with_incomplete_broker_keys(env, missing):
    del env[missing]
    with pytest.raises(RuntimeError, match=missing):
        build_office(env=env)


def test_orders_and_reads_never_wait_forever_for_the_broker(env, monkeypatch):
    waits = []

    def fake_send(self, request, **kwargs):
        waits.append(kwargs["timeout"])
        raise ConnectionError("stop here")

    monkeypatch.setattr("requests.adapters.HTTPAdapter.send", fake_send)
    office = build_office(env=env)
    with pytest.raises(ConnectionError):
        office.bracket_broker.is_market_open()
    assert waits == [(5.0, 30.0)]


def test_cycle_agent_left_on_default_calls_the_account_model(env):
    office = build_office(env=env)

    class Cycle(CycleContextMixin):
        db, settings, llm_env = office.db, office.settings, office.llm_env

    for agent in ("portfolio_manager", "ticker:AAPL", "agent_nobody_configured"):
        spec = Cycle()._get_agent_spec(agent)
        assert (spec.model, spec.endpoint) == ("account-model", "https://llm.example/v1")
