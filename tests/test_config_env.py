"""AI_FUND_* environment names, with the old TRADING_AGENT_* names read as a deprecated fallback."""

import logging
from pathlib import Path

import pytest

from config import env as env_names
from config.env import env_value
from config.paths import data_dir, resolve_db_path


@pytest.fixture(autouse=True)
def _fresh_warnings(monkeypatch):
    monkeypatch.setattr("config.env._warned", set())


def test_names_use_the_ai_fund_prefix():
    for name in (env_names.RUNTIME_URL, env_names.API_TOKEN, env_names.API_HOST, env_names.API_PORT,
                 env_names.ACCOUNT_LABEL, env_names.DATA_DIR, env_names.DB, env_names.SECRETS_PATH):
        assert name.startswith("AI_FUND_")


def test_new_name_wins_over_the_old_one():
    env = {"AI_FUND_API_PORT": "9000", "TRADING_AGENT_API_PORT": "8765"}
    assert env_value(env_names.API_PORT, env) == "9000"


def test_old_name_is_read_with_a_single_deprecation_warning(caplog):
    env = {"TRADING_AGENT_API_PORT": "8765"}
    with caplog.at_level(logging.WARNING, logger="config.env"):
        assert env_value(env_names.API_PORT, env) == "8765"
        assert env_value(env_names.API_PORT, env) == "8765"
    warnings = [r.getMessage() for r in caplog.records if "TRADING_AGENT_API_PORT" in r.getMessage()]
    assert len(warnings) == 1 and "AI_FUND_API_PORT" in warnings[0]


def test_default_when_neither_name_is_set():
    assert env_value(env_names.API_PORT, {}, default="8765") == "8765"


def test_paths_honour_the_old_names(tmp_path: Path):
    env = {"TRADING_AGENT_DATA_DIR": str(tmp_path), "TRADING_AGENT_DB": str(tmp_path / "office.db")}
    assert data_dir(env) == tmp_path
    assert resolve_db_path(env) == (tmp_path / "office.db").resolve()


def test_fresh_local_install_keeps_data_in_var(tmp_path: Path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert data_dir({}) == Path("./var")
    assert resolve_db_path({}).resolve() == (tmp_path / "var" / "ai-fund.db").resolve()


def test_existing_local_data_in_data_keeps_being_used(tmp_path: Path, monkeypatch, caplog):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("config.paths._warned", False)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "trading-agent.db").write_bytes(b"")
    with caplog.at_level(logging.WARNING, logger="config.paths"):
        assert data_dir({}) == Path("./data")
    assert resolve_db_path({}).resolve() == (tmp_path / "data" / "trading-agent.db").resolve()
    assert any("./var" in r.getMessage() for r in caplog.records)


def test_existing_control_db_in_data_keeps_being_used(tmp_path: Path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "control.db").write_bytes(b"")
    assert data_dir({}) == Path("./data")
