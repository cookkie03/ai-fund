"""Opt-in smoke test: a real cycle with real LLM, broker and fake data.

Manual launch:
    LLM_API_KEY=... LLM_MODEL=... OFFICE_SMOKE_ENDPOINT=https://host/v1 \
      uv run pytest tests/integration/test_office_smoke.py --alpaca-paper -q -s

OFFICE_SMOKE_ENDPOINT overrides the endpoint (default http://localhost:20128/v1). The broker
is fake: no order reaches Alpaca.
"""

import os
from datetime import UTC, datetime

import pytest

from agents.pi_harness import PiHarness
from bootstrap import build_test_office
from config.office_settings import OfficeSettings
from data.market_data_setup import CacheMarketDataAdapter, build_data_cache
from scheduling.tasks import ScheduledTask, TaskSource
from storage.office_db import OfficeDB


@pytest.mark.integration
def test_real_llm_cycle_on_fake_broker(tmp_path):
    api_key = os.environ.get("LLM_API_KEY")
    if not api_key:
        pytest.skip("LLM_API_KEY not set")
    endpoint = os.environ.get("OFFICE_SMOKE_ENDPOINT", "http://localhost:20128/v1")

    settings = OfficeSettings()
    settings = settings.model_copy(
        update={
            "agents": {
                name: cfg.model_copy(update={"endpoint": endpoint})
                for name, cfg in settings.agents.items()
            }
        }
    )
    runs: list[dict] = []  # one summary per agent turn: tokens, cost, duration, error
    backend = PiHarness({"LLM_API_KEY": api_key}, on_run=runs.append, request_timeout=180.0, reply_timeout=600.0)
    db = OfficeDB(str(tmp_path / "smoke.db"))
    now = datetime.now(UTC)
    market_data = None
    if os.environ.get("OFFICE_SMOKE_LIVE_DATA") == "1":
        market_data = CacheMarketDataAdapter(build_data_cache(db))
    office = build_test_office(
        db=db,
        market_data=market_data,
        backend=backend,
        settings=settings,
        clock=lambda: now,
    )

    outcome = office.deliver(
        ScheduledTask(
            agent="portfolio_manager",
            chat="AAPL",
            when=now,
            source=TaskSource.MANUAL,
            reason="smoke test: evaluate AAPL",
            data={},
        )
    )

    cycles = db.connection.execute("SELECT * FROM cycles WHERE ticker = 'AAPL'").fetchall()
    messages = db.connection.execute("SELECT author, text FROM messages").fetchall()
    tools = db.connection.execute("SELECT agent, tool, error FROM tool_calls").fetchall()
    print("outcome:", outcome)
    print("cycle:", [dict(c) for c in cycles])
    print("messages:", len(messages), "tool calls:", [(t["agent"], t["tool"]) for t in tools])
    assert cycles and cycles[-1]["status"] == "closed"
    assert messages
    for m in messages:
        print("MSG", m["author"], "|", (m["text"] or "")[:400].replace("\n", " "))
    for t in db.connection.execute("SELECT tool, params_json, result_json FROM tool_calls"):
        print("TOOL", t["tool"], t["params_json"][:250], "->", t["result_json"][:250])
    for run in runs:
        print("RUN", run)
    assert runs and all(run["status"] == "ok" for run in runs)
