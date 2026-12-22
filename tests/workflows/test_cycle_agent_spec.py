"""Agent spec fallbacks are logged, never silent."""

import logging
from pathlib import Path

from config.office_settings import AgentConfig, OfficeSettings
from storage.office_db import OfficeDB
from workflows.agent_specs import build_agent_spec


def test_unconfigured_agent_falls_back_with_a_warning(tmp_path: Path, caplog) -> None:
    with caplog.at_level(logging.WARNING, logger="workflows.agent_specs"):
        spec = build_agent_spec("ghost_agent", OfficeSettings(agents={}), {"LLM_MODEL": "account-model"})
    assert spec.model == "account-model"
    assert any("ghost_agent" in r.getMessage() and "default" in r.getMessage() for r in caplog.records)


def test_unreadable_prompt_file_is_logged(tmp_path: Path, caplog) -> None:
    db = OfficeDB(tmp_path / "office.db")
    cfg = AgentConfig(model="m", endpoint="e", effort="low", system_prompt_path=str(tmp_path / "missing.md"))
    try:
        with caplog.at_level(logging.WARNING, logger="workflows.agent_specs"):
            build_agent_spec("pm", OfficeSettings(agents={"portfolio_manager": cfg}), {}, db)
        assert any("missing.md" in r.getMessage() for r in caplog.records)
    finally:
        db.close()
