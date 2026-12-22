"""AI_FUND_* environment names and the local data folder."""

import logging
from pathlib import Path

import pytest

from config import env as env_names
from config.env import env_value
from config.paths import data_dir, resolve_db_path


@pytest.fixture
def repository(tmp_path: Path, monkeypatch) -> Path:
    """An empty stand-in for the repository folder, so tests never see the real local data."""
    monkeypatch.setattr("config.paths.LOCAL_DATA_DIR", tmp_path / "var")
    monkeypatch.setattr("config.paths.LEGACY_LOCAL_DATA_DIR", tmp_path / "data")
    monkeypatch.setattr("config.paths._warned", False)
    return tmp_path


def test_names_use_the_ai_fund_prefix():
    for name in (env_names.RUNTIME_URL, env_names.API_TOKEN, env_names.API_HOST, env_names.API_PORT,
                 env_names.ACCOUNT_LABEL, env_names.DATA_DIR, env_names.DB, env_names.SECRETS_PATH):
        assert name.startswith("AI_FUND_")


def test_value_comes_from_the_given_mapping_not_from_the_process(monkeypatch):
    monkeypatch.setenv("AI_FUND_API_PORT", "1111")
    assert env_value(env_names.API_PORT, {"AI_FUND_API_PORT": "9000"}) == "9000"
    assert env_value(env_names.API_PORT) == "1111"


def test_old_trading_agent_names_are_no_longer_read(repository):
    env = {"TRADING_AGENT_API_PORT": "8765", "TRADING_AGENT_DB": "/old/office.db"}
    assert env_value(env_names.API_PORT, env) is None
    assert resolve_db_path(env) == repository / "var" / "ai-fund.db"


def test_default_when_the_name_is_not_set():
    assert env_value(env_names.API_PORT, {}, default="8765") == "8765"


def test_explicit_paths_win(tmp_path: Path):
    env = {"AI_FUND_DATA_DIR": str(tmp_path), "AI_FUND_DB": str(tmp_path / "office.db")}
    assert data_dir(env) == tmp_path
    assert resolve_db_path(env) == (tmp_path / "office.db").resolve()


def test_local_data_stays_in_the_repository_from_any_folder(tmp_path: Path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    repository = Path(__file__).resolve().parent.parent
    assert data_dir({}) in (repository / "var", repository / "data")


def test_fresh_local_install_keeps_data_in_var(repository: Path):
    assert data_dir({}) == repository / "var"
    assert resolve_db_path({}) == repository / "var" / "ai-fund.db"


def test_existing_local_data_in_data_keeps_being_used(repository: Path, caplog):
    (repository / "data").mkdir()
    (repository / "data" / "trading-agent.db").write_bytes(b"")
    with caplog.at_level(logging.WARNING, logger="config.paths"):
        assert data_dir({}) == repository / "data"
    assert resolve_db_path({}) == repository / "data" / "trading-agent.db"
    assert any("still using it" in r.getMessage() for r in caplog.records)


def test_existing_control_db_in_data_keeps_being_used(repository: Path):
    (repository / "data").mkdir()
    (repository / "data" / "control.db").write_bytes(b"")
    assert data_dir({}) == repository / "data"
