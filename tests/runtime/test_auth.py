"""Browser setup, login, sessions, internal token, reset file and static cockpit."""

from pathlib import Path

import pytest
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

    assert client.get("/v1/auth/status").json() == {
        "setup_required": False,
        "authenticated": True,
        "username": "admin",
        "account_id": "",
    }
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
