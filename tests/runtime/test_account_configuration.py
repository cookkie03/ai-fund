"""Account configuration from the cockpit: bad values refused, rotation visible, deleted data left alone."""

import pytest
from fastapi.testclient import TestClient

from interface.cli import main
from runtime.http import create_app
from runtime.supervisor import Supervisor, _AccountRuntime
from storage.control import ControlStore

BROKER_URL = "https://broker.example"


@pytest.fixture
def store(tmp_path):
    return ControlStore(tmp_path)


@pytest.fixture
def supervisor(store):
    return Supervisor(store)


@pytest.fixture
def client(tmp_path, supervisor):
    app = create_app(supervisor=supervisor, token="test-internal-token", data_dir=tmp_path)
    return TestClient(app)


def create(client, name="Main", **fields):
    return client.post("/v1/accounts", json={"name": name, "broker_url": BROKER_URL, **fields})


class RunningAccount:
    """Stands in for a Runtime that has been started."""

    stopped = False

    def stop(self):
        self.stopped = True


def mark_running(supervisor, store, account_id):
    running = _AccountRuntime(account_id)
    running.runtime = RunningAccount()
    running.status = "running"
    running.config_version_at_start = store.get_account(account_id).config_version
    supervisor._runtimes[account_id] = running
    return running.runtime


@pytest.mark.parametrize(
    "url", ["nonsense", "ftp://broker.example", "https://", "https://user:password@broker.example", "http://[bad"]
)
def test_urls_are_validated_before_anything_is_saved(client, store, url):
    assert client.post("/v1/accounts", json={"name": "Main", "broker_url": url}).status_code == 422
    assert store.list_accounts() == []

    create(client)
    assert client.patch("/v1/accounts/acc_1", json={"broker_url": url}).status_code == 422
    assert client.put("/v1/accounts/acc_1/llm_endpoints/x", json={"base_url": url}).status_code == 422
    assert store.get_account("acc_1").broker_url == BROKER_URL
    assert store.list_llm_endpoints("acc_1") == []


def test_keys_with_a_line_break_are_refused_without_repeating_them(client, store):
    """HTTP libraries print the whole header, key included, when a key contains a line break."""
    bad = "sk-secret\nvalue"
    assert create(client, broker_key=bad).status_code == 422
    assert store.list_accounts() == []

    create(client)
    responses = [
        client.patch("/v1/accounts/acc_1", json={"broker_key": bad}),
        client.patch("/v1/accounts/acc_1", json={"broker_secret": bad}),
        client.put("/v1/accounts/acc_1/llm_endpoints/x", json={"base_url": BROKER_URL, "api_key": bad}),
        client.put("/v1/accounts/acc_1/vendor_credentials/fmp_api_key", json={"value": bad}),
        client.put("/v1/accounts/acc_1/custom_keys/mine", json={"value": bad}),
    ]
    for response in responses:
        assert response.status_code == 422
        assert "sk-secret" not in response.text
    assert store.list_secret_last4("acc_1") == []


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("PATCH", "", {"broker_key": "new-key"}),
        ("PATCH", "", {"broker_secret": ""}),
        ("PUT", "/vendor_credentials/fmp_api_key", {"value": "new-key"}),
        ("DELETE", "/vendor_credentials/fmp_api_key", None),
        ("PUT", "/custom_keys/mine", {"value": "new-key"}),
    ],
)
def test_changing_a_key_asks_for_a_restart(client, store, supervisor, method, path, body):
    """The running account keeps the old key until it restarts: the cockpit has to say so."""
    create(client, broker_key="old-key", broker_secret="old-secret")
    client.put("/v1/accounts/acc_1/vendor_credentials/fmp_api_key", json={"value": "old-key"})
    mark_running(supervisor, store, "acc_1")
    assert client.get("/v1/accounts").json()[0]["pending_restart"] is False

    assert client.request(method, f"/v1/accounts/acc_1{path}", json=body).status_code == 200
    assert client.get("/v1/accounts").json()[0]["pending_restart"] is True


def test_a_new_account_never_opens_the_database_of_a_deleted_one(client, store, supervisor):
    create(client, "Old")
    old = store.get_account("acc_1")
    runtime = mark_running(supervisor, store, "acc_1")

    assert client.delete("/v1/accounts/acc_1?confirm=true").status_code == 200
    assert runtime.stopped
    assert supervisor.first_running() is None

    assert create(client, "New").status_code == 201
    assert store.list_accounts()[0].db_path != old.db_path


@pytest.mark.parametrize("port", ["abc", "0", "70000"])
def test_an_invalid_port_is_explained(monkeypatch, capsys, port):
    monkeypatch.setenv("AI_FUND_API_PORT", port)
    assert main(["run"]) == 1
    assert "between 1 and 65535" in capsys.readouterr().out
