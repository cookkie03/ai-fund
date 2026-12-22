"""Browser setup, login, sessions, internal token, reset file and static cockpit."""

import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from bootstrap import build_test_office
from runtime.core import Runtime
from runtime.http import create_app
from storage import auth
from storage.auth import AuthStore, hash_password, verify_password
from storage.office_db import OfficeDB

PASSWORD = "correct horse battery"


@pytest.fixture(autouse=True)
def _reset_rate_limiter():
    auth._login_failures.clear()
    yield
    auth._login_failures.clear()


@pytest.fixture
def runtime(tmp_path):
    return Runtime(office=build_test_office(db=OfficeDB(tmp_path / "office.db")))


@pytest.fixture
def data_dir(tmp_path):
    d = tmp_path / "data"
    d.mkdir()
    return d


def browser(runtime, data_dir, frontend_dir=None):
    """A client without the internal token, like a browser."""
    app = create_app(runtime, data_dir=data_dir, frontend_dir=frontend_dir)
    return TestClient(app, headers={"Authorization": ""})


def test_password_hash_roundtrip_and_salted():
    h1, s1 = hash_password(PASSWORD)
    h2, s2 = hash_password(PASSWORD)
    assert (h1, s1) != (h2, s2)
    assert verify_password(PASSWORD, h1, s1)
    assert not verify_password("wrong password", h1, s1)


def test_first_run_requires_setup_then_logs_in(runtime, data_dir):
    client = browser(runtime, data_dir)
    assert client.get("/v1/auth/status").json() == {"setup_required": True, "authenticated": False}
    assert client.get("/v1/health").status_code == 401

    assert client.post("/v1/auth/setup", json={"password": "short"}).status_code == 422
    resp = client.post("/v1/auth/setup", json={"password": PASSWORD})
    assert resp.status_code == 200
    cookie = resp.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie

    assert client.get("/v1/auth/status").json() == {"setup_required": False, "authenticated": True}
    assert client.get("/v1/health").status_code == 200


def test_setup_only_once(runtime, data_dir):
    client = browser(runtime, data_dir)
    client.post("/v1/auth/setup", json={"password": PASSWORD})
    other = browser(runtime, data_dir)
    assert other.post("/v1/auth/setup", json={"password": "another password"}).status_code == 409


def test_login_logout_and_protected_routes(runtime, data_dir):
    browser(runtime, data_dir).post("/v1/auth/setup", json={"password": PASSWORD})
    client = browser(runtime, data_dir)
    assert client.get("/v1/read/settings").status_code == 401
    assert client.post("/v1/auth/login", json={"password": "wrong password"}).status_code == 401
    assert client.post("/v1/auth/login", json={"password": PASSWORD}).status_code == 200
    assert client.get("/v1/read/settings").status_code == 200

    client.post("/v1/auth/logout")
    assert client.get("/v1/read/settings").status_code == 401


def test_secure_cookie_behind_https_proxy(runtime, data_dir):
    client = browser(runtime, data_dir)
    resp = client.post(
        "/v1/auth/setup", json={"password": PASSWORD}, headers={"X-Forwarded-Proto": "https"}
    )
    assert "secure" in resp.headers["set-cookie"].lower()


def test_sessions_are_stored_hashed(runtime, data_dir):
    client = browser(runtime, data_dir)
    client.post("/v1/auth/setup", json={"password": PASSWORD})
    cookie = client.cookies.get(auth.SESSION_COOKIE_NAME)
    raw = (data_dir / "control.db").read_bytes()
    assert cookie and cookie.encode() not in raw


def test_internal_token_generated_0600_and_accepted(runtime, data_dir):
    create_app(runtime, data_dir=data_dir)
    token_file = data_dir / "internal-token"
    assert oct(token_file.stat().st_mode & 0o777) == "0o600"
    token = token_file.read_text().strip()
    client = TestClient(create_app(runtime, data_dir=data_dir), headers={"Authorization": f"Bearer {token}"})
    assert client.get("/v1/health").status_code == 200


def test_reset_file_clears_password_and_sessions(runtime, data_dir):
    client = browser(runtime, data_dir)
    client.post("/v1/auth/setup", json={"password": PASSWORD})
    (data_dir / "reset-password").touch()

    restarted = create_app(runtime, data_dir=data_dir)  # reset is applied at startup
    assert not (data_dir / "reset-password").exists()
    assert not AuthStore(data_dir / "control.db").has_password()
    old_session = TestClient(restarted, headers={"Authorization": ""}, cookies=dict(client.cookies))
    assert old_session.get("/v1/health").status_code == 401
    assert old_session.get("/v1/auth/status").json()["setup_required"] is True


def test_login_rate_limited(runtime, data_dir):
    browser(runtime, data_dir).post("/v1/auth/setup", json={"password": PASSWORD})
    client = browser(runtime, data_dir)
    for _ in range(auth.LOGIN_FAILURE_LIMIT):
        assert client.post("/v1/auth/login", json={"password": "wrong password"}).status_code == 401
    assert client.post("/v1/auth/login", json={"password": PASSWORD}).status_code == 429


def test_healthz_is_public(runtime, data_dir):
    assert browser(runtime, data_dir).get("/healthz").status_code == 200


def test_events_stream_requires_auth(runtime, data_dir):
    assert browser(runtime, data_dir).get("/v1/events").status_code == 401


def test_static_cockpit_with_spa_fallback_never_shadows_api(runtime, data_dir, tmp_path: Path):
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<html>cockpit</html>")
    (dist / "assets" / "app.js").write_text("console.log(1)")
    client = browser(runtime, data_dir, frontend_dir=dist)

    assert client.get("/").text == "<html>cockpit</html>"
    assert client.get("/portfolio/positions").text == "<html>cockpit</html>"
    assert client.get("/assets/app.js").text == "console.log(1)"
    assert client.get("/../secret").text == "<html>cockpit</html>"
    assert client.get("/v1/health").status_code == 401
    assert client.get("/v1/nope").status_code in (401, 404)
    assert client.get("/healthz").json() == {"ok": "true"}


def test_requests_from_another_website_are_refused(runtime, data_dir):
    """CSRF: a page on another address or port must not act with the user's session."""
    client = browser(runtime, data_dir)
    client.post("/v1/auth/setup", json={"password": PASSWORD})
    for origin in ("https://evil.example", "http://testserver:9999", "null"):
        response = client.post("/v1/auth/logout", headers={"Origin": origin})
        assert response.status_code == 403, origin
    assert client.get("/v1/health").status_code == 200  # still logged in
    assert client.post("/v1/auth/logout", headers={"Origin": "http://testserver"}).status_code == 200


def test_old_cookie_is_useless_after_logout_and_after_expiry(runtime, data_dir):
    client = browser(runtime, data_dir)
    client.post("/v1/auth/setup", json={"password": PASSWORD})
    stolen = {"Cookie": f"{auth.SESSION_COOKIE_NAME}={client.cookies[auth.SESSION_COOKIE_NAME]}"}
    client.post("/v1/auth/logout")
    assert browser(runtime, data_dir).get("/v1/health", headers=stolen).status_code == 401

    store = AuthStore(data_dir / "control.db")
    expired = store.create_session(store.get_user_id(), ttl_days=-1)
    cookie = {"Cookie": f"{auth.SESSION_COOKIE_NAME}={expired}"}
    assert browser(runtime, data_dir).get("/v1/health", headers=cookie).status_code == 401


def test_parallel_guesses_cannot_pass_the_login_limit(runtime, data_dir, monkeypatch):
    """Every attempt counts before its password is checked, so sending many at once gains nothing."""
    client = browser(runtime, data_dir)
    client.post("/v1/auth/setup", json={"password": PASSWORD})
    checked = []
    everyone_waits = threading.Barrier(auth.LOGIN_FAILURE_LIMIT)

    def slow_check(self, password):
        checked.append(password)
        everyone_waits.wait(timeout=5)
        return False

    monkeypatch.setattr(AuthStore, "verify_password", slow_check)
    with ThreadPoolExecutor(12) as pool:
        attempts = [pool.submit(client.post, "/v1/auth/login", json={"password": "wrong"}) for _ in range(12)]
    statuses = sorted(a.result().status_code for a in attempts)
    assert len(checked) == auth.LOGIN_FAILURE_LIMIT
    assert statuses == [401] * 5 + [429] * 7


def test_open_event_stream_closes_after_logout(runtime, data_dir, monkeypatch):
    monkeypatch.setattr("runtime.api.events.AUTH_RECHECK_SECONDS", 0)
    app = create_app(runtime, data_dir=data_dir)
    store = AuthStore(data_dir / "control.db")
    store.create_password(PASSWORD)
    session = store.create_session(store.get_user_id())
    stream_events = next(r.endpoint for r in app.routes if r.path == "/v1/events")
    cookie = f"{auth.SESSION_COOKIE_NAME}={session}".encode()

    async def never_disconnects():
        await asyncio.sleep(3600)

    async def read_until_closed():
        request = Request(
            {"type": "http", "method": "GET", "path": "/v1/events", "query_string": b"after=0",
             "headers": [(b"cookie", cookie)], "app": app},
            receive=never_disconnects,
        )
        chunks = (await stream_events(request)).body_iterator
        runtime.event_log.append(type="test.first", subject="test", payload={}, actor="test")
        assert "test.first" in await anext(chunks)
        store.delete_session(session)
        async for _ in chunks:
            pass

    asyncio.run(asyncio.wait_for(read_until_closed(), timeout=5))


def test_api_schema_is_not_public(runtime, data_dir):
    client = browser(runtime, data_dir)
    for path in ("/openapi.json", "/docs", "/redoc"):
        assert client.get(path).status_code == 404


def test_control_db_is_readable_only_by_its_owner(tmp_path):
    db_path = tmp_path / "control.db"
    auth.AuthStore(db_path)
    assert db_path.stat().st_mode & 0o777 == 0o600

    db_path.chmod(0o644)  # a file made by an older version is corrected at the next start
    auth.AuthStore(db_path)
    assert db_path.stat().st_mode & 0o777 == 0o600


def test_events_stream_refuses_a_position_that_is_not_a_number(runtime, data_dir):
    client = browser(runtime, data_dir)
    client.post("/v1/auth/setup", json={"password": PASSWORD})
    assert client.get("/v1/events?after=abc").status_code == 422
    assert client.get("/v1/events", headers={"Last-Event-ID": "abc"}).status_code == 422
