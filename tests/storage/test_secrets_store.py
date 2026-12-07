"""The secrets store lives with the database and feeds the engine's environment."""

from pathlib import Path

from storage.secrets import SecretsManager, default_secrets_path, runtime_env


def test_store_sits_next_to_database_when_no_override(tmp_path):
    env = {"TRADING_AGENT_DB": str(tmp_path / "vol" / "trading-agent.db")}

    assert default_secrets_path(env) == (tmp_path / "vol" / "secrets.env").resolve()


def test_explicit_path_overrides_database_location(tmp_path):
    env = {
        "TRADING_AGENT_DB": str(tmp_path / "vol" / "trading-agent.db"),
        "TRADING_AGENT_SECRETS_PATH": str(tmp_path / "elsewhere.env"),
    }

    assert default_secrets_path(env) == Path(tmp_path / "elsewhere.env")


def test_saved_secret_overrides_process_env_for_the_engine(tmp_path):
    env = {"TRADING_AGENT_DB": str(tmp_path / "trading-agent.db"), "ALPACA_API_KEY": "from-env"}
    manager = SecretsManager(secrets_path=default_secrets_path(env))
    manager.set("ALPACA_API_KEY", "from-cockpit", actor="test", reason="test")
    manager.set("LLM_API_KEY", "llm-from-cockpit", actor="test", reason="test")

    effective = runtime_env(env)

    assert effective["ALPACA_API_KEY"] == "from-cockpit"
    assert effective["LLM_API_KEY"] == "llm-from-cockpit"
    assert effective["TRADING_AGENT_DB"] == env["TRADING_AGENT_DB"]


def test_without_store_the_environment_is_unchanged(tmp_path):
    env = {"TRADING_AGENT_DB": str(tmp_path / "trading-agent.db"), "LLM_API_KEY": "k"}

    assert runtime_env(env) == env


def test_store_follows_data_dir_when_db_path_not_set(tmp_path):
    env = {"TRADING_AGENT_DATA_DIR": str(tmp_path / "vol")}

    assert default_secrets_path(env) == (tmp_path / "vol" / "secrets.env").resolve()
