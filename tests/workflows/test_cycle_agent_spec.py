"""Agent spec fallbacks are logged, never silent."""

import logging
from pathlib import Path
from types import SimpleNamespace

from storage.office_db import OfficeDB
from workflows.cycle_context import CycleContextMixin


class _Settings:
    def __init__(self, agents: dict) -> None:
        self._agents = agents

    def get_agent(self, name: str):
        return self._agents[name]


class _Cycle(CycleContextMixin):
    def __init__(self, db: OfficeDB, settings: _Settings) -> None:
        self.db = db
        self.settings = settings


def test_unconfigured_agent_falls_back_with_a_warning(tmp_path: Path, caplog) -> None:
    db = OfficeDB(tmp_path / "office.db")
    try:
        with caplog.at_level(logging.WARNING, logger="workflows.cycle_context"):
            spec = _Cycle(db, _Settings({}))._get_agent_spec("ghost_agent")
        assert spec.model
        assert any("ghost_agent" in r.getMessage() and "default" in r.getMessage() for r in caplog.records)
    finally:
        db.close()


def test_unreadable_prompt_file_is_logged(tmp_path: Path, caplog) -> None:
    db = OfficeDB(tmp_path / "office.db")
    cfg = SimpleNamespace(model="m", endpoint="e", effort="low", system_prompt_path=str(tmp_path / "missing.md"))
    try:
        with caplog.at_level(logging.WARNING, logger="workflows.cycle_context"):
            _Cycle(db, _Settings({"pm": cfg}))._get_agent_spec("pm")
        assert any("missing.md" in r.getMessage() for r in caplog.records)
    finally:
        db.close()
