"""Accounts backend: control store, supervisor lifecycle and account HTTP routes."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from unittest.mock import patch

import pytest

from runtime.supervisor import Supervisor
from storage import auth
from storage.auth import AuthStore
from storage.control import (
    ACCOUNT_ID_PREFIX,
    SECRET_KIND_BROKER,
    SECRET_KIND_CUSTOM,
    SECRET_KIND_LLM,
    SECRET_KIND_VENDOR,
    ControlStore,
    account_db_path,
    account_env_mapping,
)


@pytest.fixture(autouse=True)
def _reset_login_limiter():
    auth._login_failures.clear()
    yield
    auth._login_failures.clear()


# ---------------------------------------------------------------------------
# ControlStore
# ---------------------------------------------------------------------------

def _make_store(tmp_path) -> ControlStore:
    return ControlStore(tmp_path / "data")


def test_encryption_at_rest_secret_not_in_db_bytes(tmp_path):
    store = _make_store(tmp_path)
    acc = store.create_account("Prova", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.set_secret(acc.id, SECRET_KIND_BROKER, "api_key", "SUPER-SECRET-KEY-1234")
    store.set_secret(acc.id, SECRET_KIND_BROKER, "secret_key", "s3cr3t-s3cr3t-s3cr3t-5678")

    raw = (tmp_path / "data" / "control.db").read_bytes()
    assert b"SUPER-SECRET-KEY-1234" not in raw
    assert b"s3cr3t-s3cr3t-s3cr3t-5678" not in raw

    # Decryptable internally, last4 only exposed.
    assert store.get_secret(acc.id, SECRET_KIND_BROKER, "api_key") == "SUPER-SECRET-KEY-1234"
    last4 = store.list_secret_last4(acc.id)
    api_rows = [r for r in last4 if r["kind"] == SECRET_KIND_BROKER and r["name"] == "api_key"]
    assert api_rows[0]["last4"] == "1234"
    sec_rows = [r for r in last4 if r["kind"] == SECRET_KIND_BROKER and r["name"] == "secret_key"]
    assert sec_rows[0]["last4"] == "5678"


def test_account_crud_and_validation(tmp_path):
    store = _make_store(tmp_path)
    a1 = store.create_account("Uno", "alpaca", "https://paper-api.alpaca.markets",
                              str(account_db_path("acc_1", tmp_path / "data")))
    assert a1.id.startswith(ACCOUNT_ID_PREFIX)
    assert a1.name == "Uno"

    # Duplicate name -> 409 equivalent (ValueError).
    with pytest.raises(ValueError, match="already exists"):
        store.create_account("Uno", "alpaca", None, str(account_db_path("acc_2", tmp_path / "data")))

    # Update name.
    a1 = store.update_account(a1.id, name="Uno-aggiornato")
    assert a1.name == "Uno-aggiornato"
    assert store.get_account_by_name("Uno") is None
    assert store.get_account_by_name("Uno-aggiornato") is not None

    # config_version bumps on change.
    v1 = a1.config_version
    store.update_account(a1.id, broker_url="https://api.alpaca.markets")
    assert store.get_account(a1.id).config_version == v1 + 1


def test_llm_endpoints_exactly_one_default(tmp_path):
    store = _make_store(tmp_path)
    acc = store.create_account("Llm", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "openrouter/free", is_default=True)
    store.upsert_llm_endpoint(acc.id, "local", "http://localhost:11434/v1", "llama3", is_default=False)

    default = store.get_default_llm_endpoint(acc.id)
    assert default is not None and default["name"] == "openrouter"
    endpoints = store.list_llm_endpoints(acc.id)
    assert sum(1 for e in endpoints if e["is_default"]) == 1

    # Removing the default re-promotes another endpoint.
    store.delete_llm_endpoint(acc.id, "openrouter")
    default = store.get_default_llm_endpoint(acc.id)
    assert default is not None and default["name"] == "local"


def test_env_mapping_isolation(tmp_path, monkeypatch):
    store = _make_store(tmp_path)
    acc = store.create_account("Iso", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.set_secret(acc.id, SECRET_KIND_BROKER, "api_key", "AK-ACC-KEY")
    store.set_secret(acc.id, SECRET_KIND_BROKER, "secret_key", "ACC-SECRET-KEY")
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "openrouter/free", is_default=True)
    store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", "LLM-ACC-KEY")
    store.set_secret(acc.id, SECRET_KIND_VENDOR, "fmp_api_key", "VENDOR-ACC-KEY")

    # Leftover process env must NOT leak into the account mapping.
    monkeypatch.setenv("ALPACA_API_KEY", "PROCESS-LEAK-KEY")
    monkeypatch.setenv("ALPACA_SECRET_KEY", "PROCESS-LEAK-SECRET")
    monkeypatch.setenv("LLM_BASE_URL", "https://process-leak.example/v1")
    monkeypatch.setenv("OPENBB_FMP_API_KEY", "PROCESS-VENDOR-LEAK")

    env = account_env_mapping(acc, store)
    assert env["ALPACA_API_KEY"] == "AK-ACC-KEY"
    assert env["ALPACA_SECRET_KEY"] == "ACC-SECRET-KEY"
    assert env["ALPACA_TRADING_URL"] == "https://paper-api.alpaca.markets"
    assert env["LLM_BASE_URL"] == "https://openrouter.ai/api/v1"
    assert env["LLM_API_KEY"] == "LLM-ACC-KEY"
    assert env["OPENBB_FMP_API_KEY"] == "VENDOR-ACC-KEY"
    assert env["TRADING_AGENT_ACCOUNT_LABEL"] == "Iso"
    # Process values must not be present.
    assert "PROCESS-LEAK-KEY" not in env.values()
    assert "PROCESS-VENDOR-LEAK" not in env.values()


def test_migration_adopts_legacy_db_once(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    # Legacy DB file present.
    (data_dir / "trading-agent.db").write_bytes(b"legacy-sqlite")
    monkeypatch.setenv("ALPACA_TRADING_URL", "https://paper-api.alpaca.markets")
    monkeypatch.setenv("ALPACA_API_KEY", "MIG-KEY")
    monkeypatch.setenv("ALPACA_SECRET_KEY", "MIG-SECRET")
    monkeypatch.setenv("LLM_BASE_URL", "https://openrouter.ai/api/v1")
    monkeypatch.setenv("LLM_API_KEY", "MIG-LLM-KEY")
    monkeypatch.setenv("LLM_MODEL", "openrouter/free")

    store = ControlStore(data_dir)
    from storage.control import migrate_legacy_store
    account = migrate_legacy_store(store, data_dir)
    assert account is not None
    assert account.name == "Principale"
    assert account.db_path == str((data_dir / "trading-agent.db").resolve())

    # Secrets imported once.
    assert store.get_secret(account.id, SECRET_KIND_BROKER, "api_key") == "MIG-KEY"
    assert store.get_secret(account.id, SECRET_KIND_BROKER, "secret_key") == "MIG-SECRET"
    default = store.get_default_llm_endpoint(account.id)
    assert default is not None and default["name"] == "openrouter.ai"
    assert store.get_secret(account.id, SECRET_KIND_LLM, "openrouter.ai") == "MIG-LLM-KEY"

    # Second call: no-op (conti già presenti).
    account2 = migrate_legacy_store(store, data_dir)
    assert account2 is None
    assert store.list_accounts() == [account]


# ---------------------------------------------------------------------------
# Supervisor lifecycle
# ---------------------------------------------------------------------------

class _FakeRuntime:
    """Ministro runtime falso per test di routing e stato."""

    def __init__(self, health=None) -> None:
        self.scheduler = _FakeScheduler()
        self._read = _FakeRead(health or {"account_label": "fake", "runtime_version": "0.1.0"})

    @property
    def read(self):
        return self._read

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass


class _FakeScheduler:
    def stop(self) -> None:
        pass

    def run(self) -> None:
        pass


class _HealthDTO:
    def __init__(self, d):
        self._d = d

    def model_dump(self):
        return dict(self._d)


class _FakeRead:
    def __init__(self, health):
        self._health = health

    def health(self):
        return _HealthDTO(self._health)


def _make_supervisor_with_account(tmp_path, name="Principale", running=False):
    store = ControlStore(tmp_path / "data")
    acc = store.create_account(name, "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.set_secret(acc.id, SECRET_KIND_BROKER, "api_key", "AK1")
    store.set_secret(acc.id, SECRET_KIND_BROKER, "secret_key", "SK1")
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "model", is_default=True)
    store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", "LK1")
    sup = Supervisor(store)
    if running:
        ar = type("AR", (), {})()
        ar.account_id = acc.id
        ar.runtime = _FakeRuntime()
        ar.scheduler_thread = None
        ar.status = "running"
        ar.status_detail = None
        ar.missing = []
        ar.pending_restart = False
        ar.config_version_at_start = acc.config_version
        ar.started_at = datetime.now(UTC).isoformat()
        sup._runtimes[acc.id] = ar
    return store, sup, acc


def test_supervisor_needs_setup_without_creds(tmp_path):
    store = ControlStore(tmp_path / "data")
    acc = store.create_account("Vuoto", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    sup = Supervisor(store)
    sup.start_all()
    ar = sup.get(acc.id)
    assert ar.status == "needs_setup"
    assert "broker_key" in ar.missing or "broker_secret" in ar.missing or "llm_endpoint" in ar.missing


def test_supervisor_running_and_restart(tmp_path):
    store, sup, acc = _make_supervisor_with_account(tmp_path, running=True)
    assert sup.get(acc.id).status == "running"

    # Restart stops the old (fake) and rebuilds; still running.
    with patch.object(sup, "_build_runtime", return_value=_FakeRuntime()) as _b:
        ar = sup.restart(acc.id)
        assert ar.status == "running"
        assert _b.called


def test_supervisor_first_running_and_get(tmp_path):
    store, sup, acc = _make_supervisor_with_account(tmp_path, running=True)
    rt = sup.first_running()
    assert rt is not None
    assert sup.get(acc.id).runtime is not None

    # Unknown account -> None.
    assert sup.get("acc_999") is None


def test_supervisor_stop_all(tmp_path):
    store, sup, acc = _make_supervisor_with_account(tmp_path, running=True)
    sup.stop_all()
    assert acc.id not in sup._runtimes


# ---------------------------------------------------------------------------
# Account HTTP routes
# ---------------------------------------------------------------------------

def _app_with_accounts(tmp_path, accounts_running=None, token="test-internal-token"):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    (data_dir / "internal-token").write_text(token, encoding="utf-8")
    store = ControlStore(data_dir)
    acc = store.create_account("Principale", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", data_dir)))
    store.set_secret(acc.id, SECRET_KIND_BROKER, "api_key", "AK1")
    store.set_secret(acc.id, SECRET_KIND_BROKER, "secret_key", "SK1")
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "model", is_default=True)
    store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", "LK1")
    sup = Supervisor(store)
    if accounts_running:
        ar = type("AR", (), {})()
        ar.account_id = acc.id
        ar.runtime = _FakeRuntime()
        ar.scheduler_thread = None
        ar.status = "running"
        ar.status_detail = None
        ar.missing = []
        ar.pending_restart = False
        ar.config_version_at_start = acc.config_version
        ar.started_at = datetime.now(UTC).isoformat()
        sup._runtimes[acc.id] = ar

    from runtime.http import create_app
    # A built SPA is always present in production: test the routes with its catch-all mounted.
    spa = tmp_path / "spa"
    spa.mkdir(exist_ok=True)
    (spa / "index.html").write_text("<!doctype html><title>spa</title>")
    app = create_app(
        supervisor=sup, token=token, host="127.0.0.1", data_dir=data_dir, frontend_dir=spa
    )
    return app, store, sup, acc


def test_list_accounts_returns_last4_only(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    resp = client.get("/v1/accounts")
    assert resp.status_code == 200
    data = resp.json()
    assert len(data) == 1
    acct = data[0]
    assert acct["id"] == acc.id
    assert acct["name"] == "Principale"
    # "AK1" has fewer than 4 chars -> last4 is "****".
    assert acct["broker"]["key_last4"] == "****"
    assert acct["broker"]["secret_set"] is True
    assert acct["llm_endpoints"][0]["key_last4"] == "****"
    # No secret values anywhere.
    payload = resp.text
    assert "AK1" not in payload
    assert "SK1" not in payload
    assert "LK1" not in payload


def test_create_account_duplicate_409(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    resp = client.post("/v1/accounts", json={"name": "Principale", "broker_url": "https://x"})
    assert resp.status_code == 409

    resp = client.post("/v1/accounts", json={"name": "Seconda", "broker_url": "https://y"})
    assert resp.status_code == 201
    assert resp.json()["name"] == "Seconda"

    # Name too long -> 422.
    resp = client.post("/v1/accounts", json={"name": "a" * 61})
    assert resp.status_code == 422


def test_patch_account(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    resp = client.patch(f"/v1/accounts/{acc.id}", json={"broker_url": "https://api.alpaca.markets"})
    assert resp.status_code == 200
    assert resp.json()["broker"]["url"] == "https://api.alpaca.markets"


def test_delete_account_requires_confirm_and_keeps_db(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    db_path = account_db_path(acc.id, tmp_path / "data")
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db_path.write_text("fake-db")

    resp = client.delete(f"/v1/accounts/{acc.id}")
    assert resp.status_code == 422  # confirm missing

    resp = client.delete(f"/v1/accounts/{acc.id}?confirm=true")
    assert resp.status_code == 200
    assert resp.json() == {"ok": True}
    # DB file kept on disk.
    assert db_path.is_file()
    assert store.get_account(acc.id) is None


def test_acct_health_running_and_503_stopped(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path, accounts_running=True)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})

    resp = client.get(f"/acct/{acc.id}/v1/health")
    assert resp.status_code == 200
    assert resp.json()["account_label"] == "fake"

    # Stopped account -> 503.
    resp = client.get("/acct/acc_999/v1/health")
    assert resp.status_code == 503


def test_legacy_health_first_running(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path, accounts_running=True)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    resp = client.get("/v1/health")
    assert resp.status_code == 200
    assert resp.json()["account_label"] == "fake"


def test_test_endpoint_broker_ok(tmp_path, monkeypatch):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})

    with patch("brokers.alpaca.AlpacaBroker.from_credentials") as fake_from:
        fake_broker = _FakeBroker()
        fake_from.return_value = fake_broker
        resp = client.post(f"/v1/accounts/{acc.id}/test", json={"target": "broker"})
    assert resp.status_code == 200
    assert resp.json()["ok"] is True


def test_test_endpoint_llm_ok(tmp_path, monkeypatch):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})

    with patch("httpx.Client") as fake_client:
        resp = fake_client.return_value.__enter__.return_value
        resp.get.return_value.is_success = True
        resp.get.return_value.status_code = 200
        out = client.post(f"/v1/accounts/{acc.id}/test", json={"target": "llm:openrouter"})
    assert out.status_code == 200
    assert out.json()["ok"] is True


# ---------------------------------------------------------------------------
# Custom keys (self-service, per-account credentials)
# ---------------------------------------------------------------------------

def test_custom_key_encryption_at_rest(tmp_path):
    store = _make_store(tmp_path)
    acc = store.create_account("Prova", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.set_secret(acc.id, SECRET_KIND_CUSTOM, "my_key", "SUPER-CUSTOM-KEY-1234")

    raw = (tmp_path / "data" / "control.db").read_bytes()
    assert b"SUPER-CUSTOM-KEY-1234" not in raw

    assert store.get_secret(acc.id, SECRET_KIND_CUSTOM, "my_key") == "SUPER-CUSTOM-KEY-1234"
    rows = [r for r in store.list_secret_last4(acc.id) if r["kind"] == SECRET_KIND_CUSTOM]
    assert len(rows) == 1
    assert rows[0]["name"] == "my_key"
    assert rows[0]["last4"] == "1234"


def test_custom_key_put_delete_returns_account(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})

    resp = client.put(f"/v1/accounts/{acc.id}/custom_keys/my_key", json={"value": "SUPER-CUSTOM-KEY-1234"})
    assert resp.status_code == 200
    data = resp.json()
    assert {"name": "my_key", "last4": "1234"} in data["custom_keys"]
    # The full value is never returned.
    assert "SUPER-CUSTOM-KEY-1234" not in resp.text

    # Replace updates last4.
    resp = client.put(f"/v1/accounts/{acc.id}/custom_keys/my_key", json={"value": "OTHER-KEY-9999"})
    assert resp.status_code == 200
    assert {"name": "my_key", "last4": "9999"} in resp.json()["custom_keys"]

    # Delete removes it and returns the account.
    resp = client.delete(f"/v1/accounts/{acc.id}/custom_keys/my_key")
    assert resp.status_code == 200
    assert resp.json()["custom_keys"] == []


def test_custom_key_name_validation(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    from fastapi.testclient import TestClient
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})

    # Bad names: must start with a letter, then letters/digits/underscores, max 64 chars.
    resp = client.put(f"/v1/accounts/{acc.id}/custom_keys/1bad", json={"value": "x"})
    assert resp.status_code == 422
    long_name = "a" * 65
    resp = client.put(f"/v1/accounts/{acc.id}/custom_keys/{long_name}", json={"value": "x"})
    assert resp.status_code == 422
    # Empty value.
    resp = client.put(f"/v1/accounts/{acc.id}/custom_keys/ok_name", json={"value": ""})
    assert resp.status_code == 422

    # Reserved account-key prefixes -> 409.
    for reserved in ("ALPACA_FOO", "llm_bar", "OpenBb_baz", "TRADING_AGENT_X"):
        resp = client.put(f"/v1/accounts/{acc.id}/custom_keys/{reserved}", json={"value": "x"})
        assert resp.status_code == 409, f"{reserved}: {resp.status_code} {resp.text}"

    # Valid names are accepted.
    resp = client.put(f"/v1/accounts/{acc.id}/custom_keys/my_key1", json={"value": "VALUE-1234"})
    assert resp.status_code == 200
    assert {"name": "my_key1", "last4": "1234"} in resp.json()["custom_keys"]


def test_custom_keys_env_mapping(tmp_path, monkeypatch):
    store = _make_store(tmp_path)
    acc = store.create_account("Prova", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.set_secret(acc.id, SECRET_KIND_CUSTOM, "MY_KEY", "CUSTOM-VALUE-1234")

    # A leftover process env value must not leak; the account's custom key wins.
    monkeypatch.setenv("MY_KEY", "PROCESS-LEAK")
    env = account_env_mapping(acc, store)
    assert env["MY_KEY"] == "CUSTOM-VALUE-1234"
    assert "PROCESS-LEAK" not in env.values()
    # Custom keys are not prefixed with OPENBB_.
    assert "OPENBB_MY_KEY" not in env


class _FakeBroker:
    def get_account(self):
        return type("A", (), {"equity": 10000.0})()


# ---------------------------------------------------------------------------
# OpenBB gateway: credential isolation between two accounts in one process
# ---------------------------------------------------------------------------

class _FakeObbCreds:
    def __init__(self) -> None:
        self.fmp_api_key = None
        self.fred_api_key = None


class _FakeObb:
    def __init__(self) -> None:
        self.coverage = type("Coverage", (), {})()
        self.coverage.commands = {
            ".economy.calendar": ["fmp", "fred"],
        }
        self.user = type("User", (), {})()
        self.user.credentials = _FakeObbCreds()


class _FakeResponse:
    def __init__(self, records):
        self._records = records

    def to_df(self):
        return self._records


class _CapturingCommand:
    """Registra le credenziali viste su obb.user.credentials al momento della chiamata."""

    def __init__(self, obb: _FakeObb) -> None:
        self.obb = obb
        self.seen: list[dict[str, str | None]] = []

    def __call__(self, provider: str, **kwargs: Any) -> Any:
        creds = self.obb.user.credentials
        self.seen.append({"fmp_api_key": creds.fmp_api_key, "fred_api_key": creds.fred_api_key})
        return _FakeResponse([{"provider": provider, "ok": True}])


def _fake_to_df_response(records):
    return _FakeResponse(records)


def test_openbb_gateway_credential_isolation_between_accounts(monkeypatch):
    """Due conti nello stesso processo non vedono mai le chiavi dell'altro.

    Il gateway applica le proprie credenziali subito prima della chiamata ed esegue
    la chiamata dentro lo stesso lock di module.
    """
    from data.openbb_gateway import OpenBBGateway

    obb = _FakeObb()
    gateway = OpenBBGateway(obb)
    captor = _CapturingCommand(obb)
    # Forza _resolve_command a restituire il captor (simula la risoluzione della rotta OpenBB).
    gateway._resolve_command = lambda route: captor  # type: ignore[method-assign]

    # Conto A: chiave fmp (fred nullo).
    with gateway._credential_lock:
        gateway.apply_credentials({"fmp_api_key": "KEY-A-FMP", "fred_api_key": None})
        gateway._run_unlocked("economy.calendar", "fmp")
    seen_a = captor.seen[-1]
    assert seen_a["fmp_api_key"] == "KEY-A-FMP"
    assert seen_a["fred_api_key"] is None

    # Conto B: chiave fred (fmp nullo), non deve vedere la chiave di A.
    with gateway._credential_lock:
        gateway.apply_credentials({"fmp_api_key": None, "fred_api_key": "KEY-B-FRED"})
        gateway._run_unlocked("economy.calendar", "fred")
    seen_b = captor.seen[-1]
    assert seen_b["fred_api_key"] == "KEY-B-FRED"
    assert seen_b["fmp_api_key"] is None

    # run_with_credentials applica ed esegue dentro lo stesso lock (isolation sottesa).
    with gateway._credential_lock:
        gateway.apply_credentials({"fmp_api_key": "KEY-A-FMP-2", "fred_api_key": None})
        res_c = gateway.run_with_credentials({"fmp_api_key": "KEY-A-FMP-2", "fred_api_key": None},
                                             "economy.calendar", "fmp")
    assert captor.seen[-1]["fmp_api_key"] == "KEY-A-FMP-2"
    assert captor.seen[-1]["fred_api_key"] is None
    assert res_c == [{"provider": "fmp", "ok": True}]


def test_account_gateways_never_see_each_others_keys():
    """Real path: each account's gateway replaces the whole credential set per call."""
    from data.openbb_gateway import OpenBBGateway

    obb = _FakeObb()
    obb.user.credentials.fred_api_key = "LEFTOVER-FROM-OPENBB-PLATFORM"
    captor = _CapturingCommand(obb)
    gw_a = OpenBBGateway(obb, credentials={"fmp_api_key": "KEY-A"})
    gw_b = OpenBBGateway(obb, credentials={})
    for gw in (gw_a, gw_b):
        gw._resolve_command = lambda route: captor  # type: ignore[method-assign]

    gw_a.run("economy.calendar", "fmp")
    gw_b.run("economy.calendar", "fred")
    gw_a.run("economy.calendar", "fmp")
    assert captor.seen == [
        {"fmp_api_key": "KEY-A", "fred_api_key": None},
        {"fmp_api_key": None, "fred_api_key": None},
        {"fmp_api_key": "KEY-A", "fred_api_key": None},
    ]


def test_secrets_lookup_with_account_env_ignores_global_store(tmp_path, monkeypatch):
    """A key left in the old global secrets store never reaches an account."""
    from storage.secrets import SecretsManager

    manager = SecretsManager(secrets_path=tmp_path / "secrets.env")
    manager.set("LLM_API_KEY", "OLD-GLOBAL", actor="test", reason="test")
    monkeypatch.setenv("LLM_API_KEY", "PROCESS-ENV")
    assert manager.get("LLM_API_KEY", env={"LLM_API_KEY": "ACCOUNT"}) == "ACCOUNT"
    assert manager.get("LLM_API_KEY", env={}) is None
    assert manager.get("LLM_API_KEY") == "OLD-GLOBAL"


# ---------------------------------------------------------------------------
# Supervisor: error status on start exception
# ---------------------------------------------------------------------------

def test_supervisor_error_status_on_start_exception(tmp_path, monkeypatch):
    store = ControlStore(tmp_path / "data")
    acc = store.create_account("Rotto", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.set_secret(acc.id, SECRET_KIND_BROKER, "api_key", "AK1")
    store.set_secret(acc.id, SECRET_KIND_BROKER, "secret_key", "SK1")
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                              "model", is_default=True)
    store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", "LK1")
    sup = Supervisor(store)

    def _boom(account):
        raise RuntimeError("broker handshake failed")

    monkeypatch.setattr(sup, "_build_runtime", _boom)
    sup.start_all()
    ar = sup.get(acc.id)
    assert ar.status == "error"
    assert ar.status_detail == "broker handshake failed"
    # Nessun segreto nel detail.
    assert "AK1" not in (ar.status_detail or "")
    assert "SK1" not in (ar.status_detail or "")
    assert ar.runtime is None
    # restart ricostruisce e, se il build fallisce di nuovo, resta in error.
    ar2 = sup.restart(acc.id)
    assert ar2.status == "error"


def test_spa_catch_all_never_shadows_account_routes(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path, accounts_running=True)
    from fastapi.testclient import TestClient

    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    assert client.get("/v1/accounts").headers["content-type"].startswith("application/json")
    assert client.get(f"/acct/{acc.id}/v1/health").json()["account_label"] == "fake"
    assert client.get("/acct/nope/v1/health").status_code in (404, 503)
    assert "spa" in client.get("/settings/accounts").text


# ---------------------------------------------------------------------------
# Sign-up, per-user scoping, password change and account deletion
# ---------------------------------------------------------------------------

PASSWORD = "correct horse battery"


def _browser(app):
    from fastapi.testclient import TestClient

    return TestClient(app, headers={"Authorization": ""})


def _signup(client, **overrides):
    body = {
        "username": "alice",
        "password": PASSWORD,
        "account_name": "Alice paper",
        "broker_url": "https://paper-api.alpaca.markets",
        "broker_key": "ALICE-KEY-0001",
        "broker_secret": "ALICE-SECRET-0002",
    }
    body.update(overrides)
    return client.post("/v1/auth/signup", json=body)


def test_migration_binds_existing_user_to_first_account(tmp_path):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    (data_dir / "internal-token").write_text("test-internal-token", encoding="utf-8")
    store = ControlStore(data_dir)
    acc = store.create_account(
        "Principale", "alpaca", "https://paper-api.alpaca.markets",
        str(account_db_path("acc_1", data_dir)),
    )
    before = AuthStore(data_dir / "control.db")
    before.create_user("existing", PASSWORD, "")

    from runtime.http import create_app

    create_app(supervisor=Supervisor(store), token="test-internal-token", data_dir=data_dir)

    user = AuthStore(data_dir / "control.db").get_user_by_username("existing")
    assert user is not None
    assert user["account_id"] == acc.id


def test_signup_creates_account_user_and_session(tmp_path):
    app, store, sup, _acc = _app_with_accounts(tmp_path)
    client = _browser(app)

    assert client.get("/v1/auth/status").json()["setup_required"] is True
    resp = _signup(client)
    assert resp.status_code == 200, resp.text
    account_id = resp.json()["account_id"]
    assert resp.headers["set-cookie"].lower().startswith("ta_session=")

    status = client.get("/v1/auth/status").json()
    assert status["authenticated"] is True
    assert status["setup_required"] is False
    assert status["username"] == "alice"
    assert status["account_id"] == account_id

    account = store.get_account(account_id)
    assert account is not None and account.name == "Alice paper"
    assert store.get_secret(account_id, "broker", "api_key") == "ALICE-KEY-0001"
    user = AuthStore(tmp_path / "data" / "control.db").get_user_by_username("alice")
    assert user is not None and user["account_id"] == account_id

    # The supervisor started it: incomplete (no LLM endpoint) but known.
    assert sup.get(account_id).status == "needs_setup"

    # A session only sees its own account.
    accounts = client.get("/v1/accounts").json()
    assert [a["id"] for a in accounts] == [account_id]


def test_signup_duplicate_username_account_name_and_broker_key(tmp_path):
    app, store, sup, acc = _app_with_accounts(tmp_path)
    client = _browser(app)

    # Existing account already registered with broker key "AK1".
    resp = _signup(client, username="bob", account_name="Bob", broker_key="AK1")
    assert resp.status_code == 409
    assert "already registered" in resp.json()["detail"]

    assert _signup(client).status_code == 200

    resp = _signup(client, username="alice", account_name="Other")
    assert resp.status_code == 409
    assert "Username already exists" in resp.json()["detail"]

    resp = _signup(client, username="carol", account_name="Alice paper")
    assert resp.status_code == 409
    assert "Account name already exists" in resp.json()["detail"]


def test_signup_is_rate_limited(tmp_path):
    app, _store, _sup, _acc = _app_with_accounts(tmp_path)
    client = _browser(app)

    for _ in range(auth.LOGIN_FAILURE_LIMIT):
        resp = _signup(client, account_name="Principale")
        assert resp.status_code == 409
    assert _signup(client).status_code == 429


def test_login_with_username_and_generic_error(tmp_path):
    app, _store, _sup, _acc = _app_with_accounts(tmp_path)
    client = _browser(app)
    assert _signup(client).status_code == 200
    client.post("/v1/auth/logout")

    wrong = client.post("/v1/auth/login", json={"username": "alice", "password": "wrong password"})
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "Invalid username or password"
    unknown = client.post("/v1/auth/login", json={"username": "nobody", "password": PASSWORD})
    assert unknown.status_code == 401
    assert unknown.json()["detail"] == "Invalid username or password"

    ok = client.post("/v1/auth/login", json={"username": "alice", "password": PASSWORD})
    assert ok.status_code == 200


def _two_user_app(tmp_path):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    (data_dir / "internal-token").write_text("test-internal-token", encoding="utf-8")
    store = ControlStore(data_dir)
    accounts = []
    for n, name in ((1, "Alice"), (2, "Bob")):
        acc = store.create_account(
            name, "alpaca", "https://paper-api.alpaca.markets",
            str(account_db_path(f"acc_{n}", data_dir)),
        )
        store.set_secret(acc.id, SECRET_KIND_BROKER, "api_key", f"KEY-{n}")
        store.set_secret(acc.id, SECRET_KIND_BROKER, "secret_key", f"SECRET-{n}")
        store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1",
                                  "model", is_default=True)
        store.set_secret(acc.id, SECRET_KIND_LLM, "openrouter", f"LLM-{n}")
        accounts.append(acc)

    sup = Supervisor(store)
    for acc, label in zip(accounts, ("alice-runtime", "bob-runtime"), strict=True):
        ar = type("AR", (), {})()
        ar.account_id = acc.id
        ar.runtime = _FakeRuntime({"account_label": label, "runtime_version": "0.1.0"})
        ar.scheduler_thread = None
        ar.status = "running"
        ar.status_detail = None
        ar.missing = []
        ar.pending_restart = False
        ar.config_version_at_start = acc.config_version
        ar.started_at = datetime.now(UTC).isoformat()
        sup._runtimes[acc.id] = ar

    auth_store = AuthStore(data_dir / "control.db")
    auth_store.create_user("usera", PASSWORD, accounts[0].id)
    auth_store.create_user("userb", PASSWORD, accounts[1].id)

    from runtime.http import create_app

    app = create_app(
        supervisor=sup, token="test-internal-token", data_dir=data_dir,
    )
    return app, store, sup, accounts, auth_store


def test_user_cannot_reach_another_account(tmp_path):
    app, store, sup, (acc_a, acc_b), auth_store = _two_user_app(tmp_path)
    client = _browser(app)
    assert client.post(
        "/v1/auth/login", json={"username": "usera", "password": PASSWORD}
    ).status_code == 200

    listed = client.get("/v1/accounts").json()
    assert [a["id"] for a in listed] == [acc_a.id]

    assert client.get(f"/v1/accounts/{acc_b.id}").status_code == 404
    assert client.patch(f"/v1/accounts/{acc_b.id}", json={"name": "Hacked"}).status_code == 404
    assert client.delete(f"/v1/accounts/{acc_b.id}?confirm=true").status_code == 404
    assert client.post(f"/v1/accounts/{acc_b.id}/restart").status_code == 404
    assert client.post(
        f"/v1/accounts/{acc_b.id}/test", json={"target": "broker"}
    ).status_code == 404
    assert client.get(f"/acct/{acc_b.id}/v1/health").status_code == 404

    # The un-prefixed legacy route goes to the caller's own runtime.
    assert client.get("/v1/health").json()["account_label"] == "alice-runtime"
    # Creating a second account while logged in is forbidden.
    assert client.post("/v1/accounts", json={"name": "Third"}).status_code == 403


def test_bearer_token_still_sees_all_accounts(tmp_path):
    app, _store, _sup, (acc_a, acc_b), _auth_store = _two_user_app(tmp_path)
    from fastapi.testclient import TestClient

    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    assert {a["id"] for a in client.get("/v1/accounts").json()} == {acc_a.id, acc_b.id}
    assert client.get(f"/acct/{acc_b.id}/v1/health").status_code == 200


def test_delete_own_account_removes_users_and_sessions(tmp_path):
    app, store, sup, (acc_a, acc_b), auth_store = _two_user_app(tmp_path)
    client = _browser(app)
    assert client.post(
        "/v1/auth/login", json={"username": "usera", "password": PASSWORD}
    ).status_code == 200

    resp = client.delete(f"/v1/accounts/{acc_a.id}?confirm=true")
    assert resp.status_code == 200
    assert store.get_account(acc_a.id) is None
    assert auth_store.get_user_by_username("usera") is None
    assert auth_store.get_user_by_username("userb") is not None
    assert client.get("/v1/auth/status").json()["authenticated"] is False
    assert client.get("/v1/accounts").status_code == 401


def test_change_password(tmp_path):
    app, _store, _sup, _acc = _app_with_accounts(tmp_path)
    client = _browser(app)
    assert _signup(client).status_code == 200

    wrong = client.post(
        "/v1/auth/password",
        json={"current_password": "wrong password", "new_password": "another password"},
    )
    assert wrong.status_code == 401
    ok = client.post(
        "/v1/auth/password",
        json={"current_password": PASSWORD, "new_password": "another password"},
    )
    assert ok.status_code == 200

    client.post("/v1/auth/logout")
    assert client.post(
        "/v1/auth/login", json={"username": "alice", "password": PASSWORD}
    ).status_code == 401
    assert client.post(
        "/v1/auth/login", json={"username": "alice", "password": "another password"}
    ).status_code == 200

