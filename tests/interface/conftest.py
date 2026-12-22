"""A real AI Fund instance on a local port, with synthetic data and a fake broker."""

from __future__ import annotations

import threading
import time
from types import SimpleNamespace

import pytest
import uvicorn

from bootstrap import build_test_office
from runtime.core import Runtime
from runtime.http import create_app
from runtime.supervisor import Supervisor, _AccountRuntime
from storage.control import ControlStore, account_db_path
from storage.control_secrets import SECRET_KIND_BROKER
from storage.office_db import OfficeDB
from tests.conftest import TEST_INTERNAL_TOKEN
from tests.fakes.bracket_broker import FakeBracketBroker

BROKER_SECRET = "synthetic-broker-secret-1234"

DRAFT = {
    "symbol": "AAPL",
    "side": "buy",
    "entry": "150.0",
    "stop": "145.0",
    "take_profit": "160.0",
    "quantity": "10",
    "risk_reward": "2.0",
    "notional": "1500.0",
}


@pytest.fixture
def instance(tmp_path):
    """``url``, ``account``, ``db`` and ``runtime`` of a running instance with one account."""
    data_dir = tmp_path / "data-dir"  # where clients look for the token files
    store = ControlStore(data_dir)
    account = store.create_account("Paper", "alpaca", None, str(account_db_path("acc_1", data_dir)))
    store.set_secret(account.id, SECRET_KIND_BROKER, "api_key", BROKER_SECRET)

    db = OfficeDB(tmp_path / "office.db")
    cycle_id = db.open_cycle(ticker="AAPL", opened_ts="2026-06-01T10:00:00Z")
    chat_id = db.get_or_create_chat("portfolio_manager", "AAPL")
    db.append_message(chat_id, "portfolio_manager", "Margins look solid", "original", cycle_id=cycle_id)
    db.close_cycle(cycle_id, outcome="deferred", closed_ts="2026-06-01T10:15:00Z")
    for number, ticker in enumerate(("AAPL", "MSFT"), start=1):
        db.insert_order(
            ticker=ticker, side="buy", draft={**DRAFT, "symbol": ticker}, draft_hash=f"hash{number}",
            approval_status="pending", client_order_id=f"order-{number}", status="pending",
        )
    runtime = Runtime(office=build_test_office(db=db, broker=FakeBracketBroker(), approval_mode="manual"))

    supervisor = Supervisor(store)
    running = _AccountRuntime(account.id)
    running.runtime = runtime
    running.status = "running"
    supervisor._runtimes[account.id] = running
    app = create_app(supervisor=supervisor, token=TEST_INTERNAL_TOKEN, data_dir=data_dir)

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "the test instance did not start"
        time.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    try:
        yield SimpleNamespace(
            url=f"http://127.0.0.1:{port}", account=account.id, db=db, runtime=runtime
        )
    finally:
        server.should_exit = True
        thread.join(timeout=5)
