"""Le prove sul conto paper richiedono un'opzione esplicita."""

import pytest
from fastapi.testclient import TestClient


def pytest_addoption(parser):
    parser.addoption(
        "--alpaca-paper",
        action="store_true",
        default=False,
        help="Esegue anche letture autenticate Alpaca paper (mai ordini)",
    )


def pytest_collection_modifyitems(config, items):
    if not config.getoption("--alpaca-paper"):
        for item in items:
            if "integration" in item.keywords:
                item.add_marker(pytest.mark.skip(reason="use --alpaca-paper to enable paper reads"))


@pytest.fixture(autouse=True)
def _isolated_secrets_store(tmp_path, monkeypatch):
    """Keep every test away from the real secrets store next to the dev database."""
    monkeypatch.setenv("TRADING_AGENT_SECRETS_PATH", str(tmp_path / "secrets.env"))


@pytest.fixture
def auth_token() -> str:
    """Internal bearer token used by tests to call protected /v1/* routes."""
    return "test-internal-token"


@pytest.fixture
def make_app(tmp_path, auth_token):
    """Create a FastAPI app with the internal bearer token and an isolated data dir."""

    def _factory(runtime, token=None, host="127.0.0.1"):
        from runtime.http import create_app
        return create_app(runtime, token=token or auth_token, host=host, data_dir=tmp_path)

    return _factory


@pytest.fixture
def auth_client(make_app, auth_token):
    """Create a TestClient that sends the internal bearer token on every request."""

    def _factory(runtime, token=None):
        app = make_app(runtime, token=token)
        return TestClient(app, headers={"Authorization": f"Bearer {token or auth_token}"})

    return _factory


TEST_INTERNAL_TOKEN = "test-internal-token"


@pytest.fixture(autouse=True)
def _no_built_frontend(tmp_path, monkeypatch):
    """Tests do not depend on whether ``frontend/dist`` happens to be built locally.

    Tests that need the SPA pass ``frontend_dir`` explicitly.
    """
    monkeypatch.setattr("runtime.http.default_frontend_dir", lambda: tmp_path / "no-frontend")


@pytest.fixture(autouse=True)
def _isolated_data_dir(tmp_path, monkeypatch):
    """Every test gets its own data dir (control.db, internal-token) and authenticated clients.

    The API now always requires a session or the internal token. Clients built in tests send the
    internal token by default; a test that passes its own Authorization header overrides it.
    """
    data_dir = tmp_path / "data-dir"
    data_dir.mkdir()
    (data_dir / "internal-token").write_text(TEST_INTERNAL_TOKEN, encoding="utf-8")
    monkeypatch.setenv("TRADING_AGENT_DATA_DIR", str(data_dir))
    monkeypatch.delenv("TRADING_AGENT_API_TOKEN", raising=False)

    original_init = TestClient.__init__

    def init_with_token(self, *args, headers=None, **kwargs):
        merged = {"Authorization": f"Bearer {TEST_INTERNAL_TOKEN}"}
        merged.update(headers or {})
        original_init(self, *args, headers=merged, **kwargs)

    monkeypatch.setattr(TestClient, "__init__", init_with_token)
