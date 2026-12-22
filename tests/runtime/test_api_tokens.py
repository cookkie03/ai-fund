"""The read-only token for external agents: GET only, and no GET changes state or shows a secret."""

import pytest
from fastapi.testclient import TestClient

from bootstrap import build_test_office
from runtime.core import Runtime
from runtime.events import EventLog
from runtime.http import create_app
from runtime.supervisor import Supervisor, _AccountRuntime
from storage.auth import ensure_internal_token
from storage.control import ControlStore, account_db_path
from storage.control_secrets import (
    SECRET_KIND_BROKER,
    SECRET_KIND_CUSTOM,
    SECRET_KIND_LLM,
    SECRET_KIND_VENDOR,
)
from storage.office_db import OfficeDB

PUBLIC_PATHS = {
    "/healthz", "/v1/auth/status", "/v1/auth/setup", "/v1/auth/login", "/v1/auth/logout",
}
# The names answered by the generic /v1/read/{name} route.
GENERIC_READS = [
    "agents", "chat_topics", "health", "portfolio", "orders", "order", "trades", "cycles", "cycle", "chat",
    "proposals", "dossiers", "dossier", "dossier_history", "ticker_state", "watchlist", "watchlist_activity",
    "inbox", "scheduled_tasks", "news", "news_item", "news_sources", "calendar", "bridge_conversations",
    "bridge_conversation", "bridge_actions", "briefing", "data_catalog",
]
SECRETS = {
    SECRET_KIND_BROKER: "broker-secret-value", SECRET_KIND_LLM: "llm-secret-value",
    SECRET_KIND_VENDOR: "vendor-secret-value", SECRET_KIND_CUSTOM: "custom-secret-value",
}
BROKER_URL = "https://broker.example"
PARAMS = {"ticker": "AAPL", "agent": "portfolio_manager", "topic": "AAPL", "id": "1"}


@pytest.fixture
def engine(tmp_path):
    """An engine with one running account, as (app, office database, control store)."""
    store = ControlStore(tmp_path)
    account = store.create_account("Main", "alpaca", BROKER_URL, str(account_db_path("acc_1", tmp_path)))
    for kind, value in SECRETS.items():
        store.set_secret(account.id, kind, "api_key", value)
    db = OfficeDB(account.db_path)
    running = _AccountRuntime(account.id)
    running.runtime = Runtime(office=build_test_office(db=db))
    running.status = "running"
    supervisor = Supervisor(store)
    supervisor._runtimes[account.id] = running
    return create_app(supervisor=supervisor, data_dir=tmp_path), db, store


def client_with(app, token):
    return TestClient(app, headers={"Authorization": f"Bearer {token}"}, raise_server_exceptions=False)


def read_only_client(app, tmp_path):
    return client_with(app, (tmp_path / "read-only-token").read_text())


def protected_requests(app):
    """(method, path) of every protected route, with the path parameters filled in."""
    for route in app.routes:
        if route.path in PUBLIC_PATHS:
            continue
        path = route.path.replace("{account_id}", "acc_1").replace("{field}", "x")
        names = GENERIC_READS if path.endswith("/read/{name}") else ["x"]
        for method in route.methods - {"HEAD"}:
            for name in names:
                yield method, path.replace("{name}", name)


def test_every_route_refuses_a_missing_or_unknown_token(engine):
    app, _, _ = engine
    for method, path in protected_requests(app):
        assert TestClient(app, headers={"Authorization": ""}).request(method, path).status_code == 401, path
        assert client_with(app, "wrong").request(method, path).status_code == 401, path


def test_read_only_token_file_is_private_and_kept_across_restarts(engine, tmp_path):
    token_file = tmp_path / "read-only-token"
    token = token_file.read_text()
    assert oct(token_file.stat().st_mode & 0o777) == "0o600"
    assert token != (tmp_path / "internal-token").read_text()
    create_app(data_dir=tmp_path)
    assert token_file.read_text() == token


def test_read_only_token_is_refused_on_every_write(engine, tmp_path):
    app, _, _ = engine
    client = read_only_client(app, tmp_path)
    for method, path in protected_requests(app):
        if method != "GET":
            response = client.request(method, path)
            assert (response.status_code, response.json()) == (403, {"detail": "This token is read-only"}), path


def test_no_get_changes_state_or_shows_a_secret(engine, tmp_path):
    app, db, store = engine
    client = read_only_client(app, tmp_path)
    office_before = list(db.connection.iterdump())
    with store._connect() as control:
        control_before = list(control.iterdump())
    hidden = [*SECRETS.values(), BROKER_URL, (tmp_path / "read-only-token").read_text(), (tmp_path / "internal-token").read_text()]

    for method, path in protected_requests(app):
        if method != "GET" or path.endswith("/events"):  # the stream never ends: see test below
            continue
        response = client.get(path, params=PARAMS)
        assert response.status_code not in (401, 403), path
        assert not any(value in response.text for value in hidden), path

    assert list(db.connection.iterdump()) == office_before
    with store._connect() as control:
        assert list(control.iterdump()) == control_before


def test_the_event_stream_accepts_the_read_only_token_only_with_get(engine, tmp_path):
    app, db, _ = engine
    EventLog(db).append(type="test.event", subject="test", payload={}, actor="test")
    client = read_only_client(app, tmp_path)
    with client.stream("GET", "/v1/events?after=0") as response:
        assert response.status_code == 200
        assert next(response.iter_lines()).startswith("id: ")


def test_an_empty_token_file_is_replaced_not_accepted(tmp_path):
    (tmp_path / "internal-token").touch()
    assert ensure_internal_token(tmp_path)


def test_only_the_full_token_sees_the_broker_address(engine, tmp_path):
    app, _, _ = engine
    full = client_with(app, (tmp_path / "internal-token").read_text())
    assert full.get("/v1/accounts").json()[0]["broker"]["url"] == BROKER_URL
    assert read_only_client(app, tmp_path).get("/v1/accounts").json()[0]["broker"]["url"] is None
