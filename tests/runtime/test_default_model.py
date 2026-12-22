"""Default model resolution + auto-restart behaviour.

Covers the ``Default model + auto-restart`` change:

* ``resolve_agent_llm`` resolves ``"default"`` / ``"Default"`` / ``""`` models
  and endpoints from the account env mapping (LLM_MODEL / LLM_BASE_URL), keeps
  explicit values, and falls back to the env default after a saved setting is
  reset to ``"default"``.
* ``storage/control.py`` bumps ``config_version`` on LLM endpoint upsert/delete,
  LLM secret set and default switch, but not on vendor secrets.
* ``runtime/queries.py`` ``settings()`` exposes ``agents.<id>.model`` with value
  ``"default"`` and a non-empty ``resolved``.
* HTTP: upserting an LLM endpoint restarts a running account (fake supervisor
  records the call) and does not restart a stopped one.
"""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient

from bootstrap import build_test_office
from config.office_settings import OfficeSettings, load_office_settings, resolve_agent_llm
from config.settings_store import SettingsStore
from runtime.core import Runtime
from storage.control import ControlStore, account_db_path
from storage.control_secrets import SECRET_KIND_LLM, SECRET_KIND_VENDOR
from storage.office_db import OfficeDB

# ---------------------------------------------------------------------------
# resolve_agent_llm
# ---------------------------------------------------------------------------

def _settings_with_agent(agent_name: str, **changes: Any) -> OfficeSettings:
    """Return office settings with a single agent's config overridden."""
    settings = load_office_settings("config/office.toml")
    cfg = settings.get_agent(agent_name).model_copy(update=changes)
    agents = dict(settings.agents)
    agents[agent_name] = cfg
    return settings.model_copy(update={"agents": agents})


def _env(base_url: str = "https://base.example/v1", model: str = "env-default-model") -> dict[str, str]:
    return {"LLM_BASE_URL": base_url, "LLM_MODEL": model, "LLM_API_KEY": "sk-test"}


def test_resolve_agent_llm_default_follows_env_mapping() -> None:
    """A ``default`` model follows two different env mappings to two resolved values."""
    settings = load_office_settings("config/office.toml")
    env_a = _env("https://a.example/v1", "model-a")
    env_b = _env("https://b.example/v1", "model-b")
    model_a, endpoint_a = resolve_agent_llm(settings, "market_analyst", env=env_a)
    model_b, endpoint_b = resolve_agent_llm(settings, "market_analyst", env=env_b)
    assert model_a == "model-a"
    assert endpoint_a == "https://a.example/v1"
    assert model_b == "model-b"
    assert endpoint_b == "https://b.example/v1"


def test_resolve_agent_llm_default_case_insensitive_and_empty() -> None:
    """``"Default"`` and ``""`` resolve exactly like ``"default"``."""
    settings = load_office_settings("config/office.toml")
    env = _env()
    base_model, base_endpoint = resolve_agent_llm(settings, "market_analyst", env=env)

    for model in ("Default", ""):
        overridden = _settings_with_agent("market_analyst", model=model)
        m, e = resolve_agent_llm(overridden, "market_analyst", env=env)
        assert m == base_model, f"model={model!r}"
        assert e == base_endpoint, f"model={model!r}"


def test_resolve_agent_llm_explicit_model_kept_when_default_changes() -> None:
    """An explicit (non-default) model is kept even when the env default changes."""
    env_a = _env(model="env-model-a")
    env_b = _env(model="env-model-b")
    overridden = _settings_with_agent("market_analyst", model="explicit-model")
    m_a, _ = resolve_agent_llm(overridden, "market_analyst", env=env_a)
    m_b, _ = resolve_agent_llm(overridden, "market_analyst", env=env_b)
    assert m_a == "explicit-model"
    assert m_b == "explicit-model"


def test_resolve_agent_llm_explicit_endpoint_kept() -> None:
    """An explicit endpoint is kept regardless of the env default base_url."""
    overridden = _settings_with_agent("market_analyst", endpoint="https://explicit.example/v1")
    env = _env(base_url="https://env.example/v1")
    _, e = resolve_agent_llm(overridden, "market_analyst", env=env)
    assert e == "https://explicit.example/v1"


def test_resolve_agent_llm_explicit_model_on_default_endpoint() -> None:
    """Explicit model + default endpoint -> that model on the default base_url."""
    overridden = _settings_with_agent("market_analyst", model="my-model")  # endpoint stays "" (default)
    env = _env(base_url="https://default.base.example/v1")
    m, e = resolve_agent_llm(overridden, "market_analyst", env=env)
    assert m == "my-model"
    assert e == "https://default.base.example/v1"


# ---------------------------------------------------------------------------
# Saved settings -> resolved model is the env default again
# ---------------------------------------------------------------------------

def test_saved_settings_default_returns_env_default(tmp_path) -> None:
    """agents.x.model saved as "openrouter-thing" then "default" resolves to env default."""
    base = load_office_settings("config/office.toml")
    db = OfficeDB(str(tmp_path / "office.db"))
    # v1: explicit (non-default) model.
    db.insert_settings_version("test", "v1", {}, {"agents.market_analyst.model": "openrouter-thing"})
    # v2: back to "default" -> env default applies again.
    db.insert_settings_version(
        "test", "v2", {"agents.market_analyst.model": "openrouter-thing"},
        {"agents.market_analyst.model": "default"},
    )
    settings = SettingsStore(db, base).active_settings()
    office = build_test_office(db=db, settings=settings)
    env = _env()
    resolved_model, resolved_endpoint = resolve_agent_llm(office.settings, "market_analyst", env=env)
    assert resolved_model == env["LLM_MODEL"]
    assert resolved_endpoint == env["LLM_BASE_URL"]


# ---------------------------------------------------------------------------
# settings() read exposes agents.<id>.model with value "default" + resolved
# ---------------------------------------------------------------------------

def test_settings_read_contains_agent_model_with_resolved(tmp_path) -> None:
    """runtime/queries.py settings() contains agents.<id>.model = "default" with non-empty resolved."""
    base = load_office_settings("config/office.toml")
    db = OfficeDB(str(tmp_path / "office.db"))
    db.insert_settings_version("test", "v1", {}, {"agents.market_analyst.model": "default"})
    settings = SettingsStore(db, base).active_settings()
    office = build_test_office(db=db, settings=settings)
    env = _env()
    rt = Runtime(office=office, env=env)
    result = rt.read.settings()
    agent_items = [i for section in result["sections"] for i in section["items"]]
    model_item = next(i for i in agent_items if i["key"] == "agents.market_analyst.model")
    assert model_item["value"] == "default"
    assert model_item["resolved"] not in (None, "", "—")
    assert f'{env["LLM_MODEL"]} @ {env["LLM_BASE_URL"]}' in model_item["resolved"]


# ---------------------------------------------------------------------------
# storage/control.py config_version bumps
# ---------------------------------------------------------------------------

def _make_acc(store: ControlStore, tmp_path) -> Any:
    acc = store.create_account("Main", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", "LLM-KEY")
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "model", is_default=True)
    return acc


def test_config_version_bumps_on_every_connection_change(tmp_path) -> None:
    """LLM endpoint changes, the default switch and any new key each increase config_version:
    the running account uses them only after a restart."""
    store = ControlStore(tmp_path / "data")
    acc = _make_acc(store, tmp_path)
    v0 = store.get_account(acc.id).config_version

    # upsert_llm_endpoint bumps config_version.
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "model-v2", is_default=True)
    assert store.get_account(acc.id).config_version == v0 + 1
    v1 = store.get_account(acc.id).config_version

    # delete_llm_endpoint bumps config_version.
    store.delete_llm_endpoint(acc.id, "openrouter")
    assert store.get_account(acc.id).config_version == v1 + 1
    v2 = store.get_account(acc.id).config_version

    # set_secret(kind=LLM) bumps config_version.
    store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", "LLM-KEY-2")
    assert store.get_account(acc.id).config_version == v2 + 1
    v3 = store.get_account(acc.id).config_version

    # default switch (upsert another endpoint as default) bumps config_version.
    store.upsert_llm_endpoint(acc.id, "other", "https://other.example/v1", "m",
                              is_default=True)
    assert store.get_account(acc.id).config_version == v3 + 1
    v4 = store.get_account(acc.id).config_version

    # a vendor secret bumps it too (ADR 0007, point 8).
    store.set_secret(acc.id, SECRET_KIND_VENDOR, "fmp_api_key", "VENDOR-KEY")
    assert store.get_account(acc.id).config_version == v4 + 1


# ---------------------------------------------------------------------------
# HTTP: restart only when running
# ---------------------------------------------------------------------------

class _RecordingSupervisor:
    """Fake supervisor recording restart_if_running / restart calls."""

    def __init__(self, account_id: str, running: bool = True) -> None:
        self.account_id = account_id
        self.running = running
        self.restart_if_running_calls: list[str] = []
        self.restart_calls: list[str] = []

    def get(self, account_id: str) -> Any:
        ar = type("AR", (), {})()
        ar.account_id = account_id
        ar.runtime = _FakeRuntime() if self.running else None
        ar.status = "running" if self.running else "stopped"
        ar.status_detail = None
        ar.missing = []
        ar.pending_restart = False
        ar.started_at = "2026-01-01T00:00:00+00:00"
        return ar

    def pending_restart_for(self, account_id: str) -> bool:
        return False

    def restart_if_running(self, account_id: str) -> None:
        self.restart_if_running_calls.append(account_id)
        if self.running:
            self.restart_calls.append(account_id)


class _FakeRuntime:
    def __init__(self) -> None:
        self.scheduler = _FakeScheduler()
        self._read = _FakeRead({"account_label": "fake", "runtime_version": "0.1.0"})

    @property
    def read(self) -> Any:
        return self._read

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass


class _FakeScheduler:
    def stop(self) -> None:
        pass


class _FakeRead:
    def __init__(self, health: dict[str, Any]) -> None:
        self._health = health

    def health(self) -> Any:
        return _HealthDTO(self._health)


class _HealthDTO:
    def __init__(self, d: dict[str, Any]) -> None:
        self._d = d

    def model_dump(self) -> dict[str, Any]:
        return dict(self._d)


def _make_app(tmp_path: Any, running: bool = True) -> tuple[Any, ControlStore, _RecordingSupervisor, Any]:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    (data_dir / "internal-token").write_text("test-token", encoding="utf-8")
    store = ControlStore(data_dir)
    acc = store.create_account("Main", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", data_dir)))
    store.set_secret(acc.id, "broker", "api_key", "AK1")
    store.set_secret(acc.id, "broker", "secret_key", "SK1")
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "model", is_default=True)
    store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", "LK1")
    sup = _RecordingSupervisor(acc.id, running=running)
    from runtime.http import create_app
    spa = tmp_path / "spa"
    spa.mkdir(exist_ok=True)
    (spa / "index.html").write_text("<!doctype html><title>spa</title>")
    app = create_app(supervisor=sup, token="test-token", host="127.0.0.1",
                     data_dir=data_dir, frontend_dir=spa)
    return app, store, sup, acc


def test_http_upsert_llm_endpoint_restarts_running_account(tmp_path) -> None:
    app, _store, sup, acc = _make_app(tmp_path, running=True)
    client = TestClient(app, headers={"Authorization": "Bearer test-token"})
    resp = client.put(
        f"/v1/accounts/{acc.id}/llm_endpoints/openrouter",
        json={"base_url": "https://new.example/v1", "model": "new-model", "is_default": True},
    )
    assert resp.status_code == 200, resp.text
    assert acc.id in sup.restart_if_running_calls
    assert acc.id in sup.restart_calls


def test_http_upsert_llm_endpoint_does_not_restart_stopped_account(tmp_path) -> None:
    app, _store, sup, acc = _make_app(tmp_path, running=False)
    client = TestClient(app, headers={"Authorization": "Bearer test-token"})
    resp = client.put(
        f"/v1/accounts/{acc.id}/llm_endpoints/openrouter",
        json={"base_url": "https://new.example/v1", "model": "new-model", "is_default": True},
    )
    assert resp.status_code == 200, resp.text
    assert acc.id in sup.restart_if_running_calls
    assert acc.id not in sup.restart_calls


def test_every_v1_read_route_is_also_served_per_account(tmp_path) -> None:
    """A read the UI calls under /acct/{id}/v1 must never fall through to the
    generic dispatcher's 404 just because it was registered only on /v1."""
    app, *_ = _make_app(tmp_path)
    paths = {getattr(r, "path", "") for r in app.routes}
    legacy = {p.removeprefix("/v1") for p in paths if p.startswith("/v1/read/") and "{" not in p}
    per_account = {
        p.removeprefix("/acct/{account_id}/v1") for p in paths if p.startswith("/acct/{account_id}/v1/read/")
    }
    assert legacy - per_account == set()
