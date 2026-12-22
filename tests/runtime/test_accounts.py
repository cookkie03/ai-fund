"""Accounts backend: control store, supervisor lifecycle and account HTTP routes."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from unittest.mock import patch

import pytest

from runtime.supervisor import Supervisor
from storage.account_env import account_env_mapping
from storage.control import ACCOUNT_ID_PREFIX, ControlStore, account_db_path
from storage.control_secrets import (
    SECRET_KIND_BROKER,
    SECRET_KIND_CUSTOM,
    SECRET_KIND_LLM,
    SECRET_KIND_VENDOR,
)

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
    a1 = store.update_account(a1.id, name="One-updated")
    assert a1.name == "One-updated"
    assert store.get_account_by_name("Uno") is None
    assert store.get_account_by_name("One-updated") is not None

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
    monkeypatch.setenv("AI_FUND_DB", "/process/leak.db")  # as set by compose

    env = account_env_mapping(acc, store)
    assert env["AI_FUND_DB"] == acc.db_path
    assert env["ALPACA_API_KEY"] == "AK-ACC-KEY"
    assert env["ALPACA_SECRET_KEY"] == "ACC-SECRET-KEY"
    assert env["ALPACA_TRADING_URL"] == "https://paper-api.alpaca.markets"
    assert env["LLM_BASE_URL"] == "https://openrouter.ai/api/v1"
    assert env["LLM_API_KEY"] == "LLM-ACC-KEY"
    assert env["OPENBB_FMP_API_KEY"] == "VENDOR-ACC-KEY"
    assert env["AI_FUND_ACCOUNT_LABEL"] == "Iso"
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
    from storage.account_env import migrate_legacy_store
    account = migrate_legacy_store(store, data_dir)
    assert account is not None
    assert account.name == "Main"
    assert account.db_path == str((data_dir / "trading-agent.db").resolve())
    # Refresh: upsert_llm_endpoint and set_secret bumped config_version during migration.
    account = store.get_account(account.id)

    # Secrets imported once.
    assert store.get_secret(account.id, SECRET_KIND_BROKER, "api_key") == "MIG-KEY"
    assert store.get_secret(account.id, SECRET_KIND_BROKER, "secret_key") == "MIG-SECRET"
    default = store.get_default_llm_endpoint(account.id)
    assert default is not None and default["name"] == "openrouter.ai"
    assert store.get_secret(account.id, SECRET_KIND_LLM, "openrouter.ai") == "MIG-LLM-KEY"

    # Second call: no-op (accounts already present).
    account2 = migrate_legacy_store(store, data_dir)
    assert account2 is None
    assert store.list_accounts() == [account]


# ---------------------------------------------------------------------------
# Supervisor lifecycle
# ---------------------------------------------------------------------------

class _FakeRuntime:
    """Fake runtime for routing and state tests."""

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


def _make_supervisor_with_account(tmp_path, name="Main", running=False):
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
    acc = store.create_account("Empty", "alpaca", "https://paper-api.alpaca.markets",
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
    acc = store.create_account("Main", "alpaca", "https://paper-api.alpaca.markets",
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
    assert acct["name"] == "Main"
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
    resp = client.post("/v1/accounts", json={"name": "Main", "broker_url": "https://x"})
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
    for reserved in ("ALPACA_FOO", "llm_bar", "OpenBb_baz", "ai_fund_y"):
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
    """Records the credentials seen on obb.user.credentials at call time."""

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
    """Two accounts in the same process never see each other's keys.

    The gateway applies its own credentials immediately before the call and executes
    the call within the same module lock.
    """
    from data.openbb_gateway import OpenBBGateway

    obb = _FakeObb()
    gateway = OpenBBGateway(obb)
    captor = _CapturingCommand(obb)
    # Forces _resolve_command to return the captor (simulates OpenBB route resolution).
    gateway._resolve_command = lambda route: captor  # type: ignore[method-assign]

    # Account A: fmp key (fred null).
    gateway.run_with_credentials({"fmp_api_key": "KEY-A-FMP", "fred_api_key": None}, "economy.calendar", "fmp")
    seen_a = captor.seen[-1]
    assert seen_a["fmp_api_key"] == "KEY-A-FMP"
    assert seen_a["fred_api_key"] is None

    # Account B: fred key (fmp null), must not see A's key.
    gateway.run_with_credentials({"fmp_api_key": None, "fred_api_key": "KEY-B-FRED"}, "economy.calendar", "fred")
    seen_b = captor.seen[-1]
    assert seen_b["fred_api_key"] == "KEY-B-FRED"
    assert seen_b["fmp_api_key"] is None

    # Back to A: credentials are applied and the call runs inside the same lock.
    res_c = gateway.run_with_credentials(
        {"fmp_api_key": "KEY-A-FMP-2", "fred_api_key": None}, "economy.calendar", "fmp"
    )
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
    # No secret in the detail.
    assert "AK1" not in (ar.status_detail or "")
    assert "SK1" not in (ar.status_detail or "")
    assert ar.runtime is None
    # restart rebuilds and, if the build fails again, stays in error.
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



def test_env_mapping_never_carries_the_keys_of_other_endpoints(tmp_path):
    store = _make_store(tmp_path)
    acc = store.create_account("Fb", "alpaca", "https://paper-api.alpaca.markets",
                               str(account_db_path("acc_1", tmp_path / "data")))
    store.upsert_llm_endpoint(acc.id, "openrouter", "https://openrouter.ai/api/v1", "a", is_default=True)
    store.upsert_llm_endpoint(acc.id, "tunnel", "https://tunnel.example/v1", "b", is_default=False)
    store.set_secret(acc.id, SECRET_KIND_LLM, "tunnel", "TUNNEL-KEY")

    env = account_env_mapping(acc, store)
    assert env["LLM_BASE_URL"] == "https://openrouter.ai/api/v1"
    assert not any("TUNNEL-KEY" in value for value in env.values())


def test_vendor_test_looks_at_the_key_of_that_vendor(tmp_path):
    from runtime.api.account_checks import run_account_test

    store = _make_store(tmp_path)
    account = store.create_account("Main", "alpaca", None, "x.db")
    store.set_secret(account.id, SECRET_KIND_VENDOR, "alpha_vantage_api_key", "vendor-key")
    assert run_account_test("vendor:alpha_vantage", account.id, store, None)[0] is True
    assert run_account_test("vendor:fmp", account.id, store, None)[0] is False


def test_the_broker_url_can_be_cleared(tmp_path):
    from fastapi.testclient import TestClient

    app, store, _, acc = _app_with_accounts(tmp_path)
    client = TestClient(app, headers={"Authorization": "Bearer test-internal-token"})
    response = client.patch(f"/v1/accounts/{acc.id}", json={"broker_url": ""})
    assert response.json()["broker"]["url"] is None
    assert "broker_url" in response.json()["missing"]
