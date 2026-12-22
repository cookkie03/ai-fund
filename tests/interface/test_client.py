import httpx
import pytest
from fastapi.testclient import TestClient

from bootstrap import build_test_office
from interface.client import RuntimeCallError, RuntimeClient, RuntimeUnavailable, connect
from runtime.core import Runtime
from runtime.http import create_app
from storage.office_db import OfficeDB


@pytest.fixture
def test_app(tmp_path):
    db = OfficeDB(tmp_path / "client_test.db")
    office = build_test_office(db=db)
    rt = Runtime(office=office)
    app = create_app(rt)
    return app


def test_runtime_client_command_and_read(test_app):
    test_http_client = TestClient(test_app)
    client = RuntimeClient(client=test_http_client)

    # Command
    res = client.command(
        "add_watchlist",
        {"ticker": "MSFT", "note": "Tech"},
        actor="cli",
    )
    assert res.ok is True
    assert res.data["ticker"] == "MSFT"

    # Read
    wl = client.read("watchlist")
    assert any(item["ticker"] == "MSFT" for item in wl)


def test_runtime_client_unavailable_raises_clean_error():
    # Point to a closed port on loopback
    client = RuntimeClient(base_url="http://127.0.0.1:54321")
    with pytest.raises(RuntimeUnavailable) as exc_info:
        client.health()
    assert "http://127.0.0.1:54321" in str(exc_info.value)


def _client_answering(handler) -> RuntimeClient:
    transport = httpx.MockTransport(handler)
    return RuntimeClient(client=httpx.Client(transport=transport, base_url="http://runtime.test"))


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (401, "unauthorized"),
        (403, "unauthorized"),
        (404, "not_found"),
        (422, "invalid_input"),
        (500, "runtime_error"),
        (503, "runtime_unavailable"),
    ],
)
def test_http_errors_become_stable_codes(status, code):
    client = _client_answering(lambda _request: httpx.Response(status, json={"detail": "why"}))
    with pytest.raises(RuntimeCallError, match="why") as error:
        client.read("cycles")
    assert error.value.code == code


def test_answer_that_is_not_json_is_an_error():
    client = _client_answering(lambda _request: httpx.Response(200, text="<html>"))
    with pytest.raises(RuntimeCallError, match="not JSON") as error:
        client.read("cycles")
    assert error.value.code == "runtime_error"


def test_command_timeout_tells_how_to_retry_safely():
    def _slow(request):
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(RuntimeCallError, match="repeat it with command id my-id") as error:
        _client_answering(_slow).command("enqueue_task", {}, command_id="my-id")
    assert error.value.code == "timeout"


def test_account_selects_the_route():
    paths = []

    def _record(request):
        paths.append(request.url.path)
        return httpx.Response(200, json=[])

    client = _client_answering(_record)
    client.account = "acc_2"
    client.read("cycles")
    client.accounts()
    assert paths == ["/acct/acc_2/v1/read/cycles", "/v1/accounts"]


def test_local_token_file_is_never_sent_to_another_host(monkeypatch):
    assert connect("http://127.0.0.1:9").token == "test-internal-token"
    assert connect("https://fund.example.com").token is None
    monkeypatch.setenv("AI_FUND_API_TOKEN", "remote-token")
    assert connect("https://fund.example.com").token == "remote-token"
