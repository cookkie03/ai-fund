"""Broker stream reconnect loop with backoff and reconciliation, real connected state, paper derivation."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from decimal import Decimal
from unittest.mock import MagicMock, patch

import websockets

from bootstrap import build_test_office
from execution.order_draft import OrderDraft
from execution.risk_gate import RiskGateContext
from runtime.broker_stream import AlpacaTradeUpdateStream, BrokerUpdateStream
from runtime.core import Runtime
from storage.office_db import OfficeDB
from tests.fakes.bracket_broker import FakeBracketBroker


def test_stream_implements_protocol():
    """AlpacaTradeUpdateStream must implement BrokerUpdateStream protocol."""
    stream = AlpacaTradeUpdateStream(
        api_key="key",
        secret_key="secret",
    )
    assert isinstance(stream, BrokerUpdateStream)
    assert hasattr(stream, "connected")
    assert stream.connected is False


def test_reconnection_loop_calls_reconcile_on_each_connect():
    """Stream reconnects after error and triggers reconciliation callback each time."""
    reconcile_calls = []

    def _on_reconnect():
        reconcile_calls.append(time.monotonic())

    stream = AlpacaTradeUpdateStream(
        api_key="key",
        secret_key="secret",
        on_reconnect=_on_reconnect,
        backoff_initial=0.01,
        backoff_max=0.05,
    )

    run_attempts = 0

    class MockTradingStream:
        def __init__(self, *args, **kwargs):
            pass

        def subscribe_trade_updates(self, handler):
            pass

        async def _start_ws(self):
            pass

        def run(self):
            nonlocal run_attempts
            run_attempts += 1
            asyncio.run(self._start_ws())  # the real class opens the websocket here
            if run_attempts == 1:
                raise ConnectionError("Temporary websocket disconnect")
            elif run_attempts == 2:
                # Keep running briefly then stop
                time.sleep(0.05)
                return

        def stop(self):
            pass

    with patch("alpaca.trading.stream.TradingStream", MockTradingStream):
        stream.start()
        time.sleep(0.12)
        stream.stop()

    assert run_attempts >= 2
    assert len(reconcile_calls) >= 2


def test_fill_missed_while_disconnected_is_applied_after_the_library_reconnects(tmp_path):
    """alpaca-py reconnects a dropped websocket by itself: each new connection must still reconcile."""
    db = OfficeDB(tmp_path / "reconnect.db")
    broker = FakeBracketBroker()
    office = build_test_office(db=db, broker=broker)
    draft = OrderDraft(
        symbol="AAPL", side="buy", quantity=Decimal("10"), entry=Decimal("150"), stop=Decimal("140"),
        take_profit=Decimal("170"), risk_reward=Decimal("2"), risk_amount=Decimal("100"), notional=Decimal("1500"),
    )
    ctx = RiskGateContext(
        equity=Decimal("100000"), cash=Decimal("50000"), positions={}, sector_map={"AAPL": "Technology"}
    )
    order = office.order_flow.process_accepted_order("AAPL", "BUY", draft, ctx)
    broker_order = broker.orders[order.broker_order_id]
    connected_at_drop = []
    reconnected = threading.Event()
    connections = 0

    class FakeWebsocket:
        """Authorizes, then drops the first connection while the order fills; the second stays open."""

        def __init__(self, number: int) -> None:
            self.number = number
            self.authorized = False

        async def send(self, message):
            pass

        async def close(self):
            pass

        async def recv(self):
            if not self.authorized:
                self.authorized = True
                return json.dumps({"data": {"status": "authorized"}})
            if self.number == 1:
                broker_order.status = "filled"
                broker_order.filled_quantity = Decimal("10")
                broker_order.average_fill_price = Decimal("150")
                raise websockets.WebSocketException("connection dropped")
            reconnected.set()
            await asyncio.sleep(0.01)
            raise TimeoutError  # no message for now, as asyncio.wait_for reports it

    async def fake_connect(*args, **kwargs):
        nonlocal connections
        connections += 1
        if connections == 2:
            connected_at_drop.append(stream.connected)
        return FakeWebsocket(connections)

    stream = AlpacaTradeUpdateStream(
        api_key="key", secret_key="secret", on_reconnect=office.order_flow.sync_broker_orders
    )
    with (
        patch("alpaca.trading.stream.websockets_legacy.connect", fake_connect),
        patch("alpaca.trading.stream.reconnect_delay", lambda *args: 0.0),
    ):
        stream.start()
        try:
            assert reconnected.wait(timeout=5)
            assert stream.connected is True
        finally:
            stream.stop()

    assert connected_at_drop == [False]
    assert db.get_order(order.order_id)["status"] == "filled"


def test_health_reports_real_connection_state_changes(tmp_path):
    """Health reports connected=True only when stream is truly active, and False when stopped."""
    db = OfficeDB(tmp_path / "test.db")
    office = build_test_office(db=db)

    fake_stream = MagicMock()
    fake_stream.connected = False

    rt = Runtime(office=office, broker_stream=fake_stream)
    rt.start()
    try:
        assert rt.read.health().broker_stream_connected is False

        # Now simulate connection established
        fake_stream.connected = True
        assert rt.read.health().broker_stream_connected is True

        # Now simulate disconnect
        fake_stream.connected = False
        assert rt.read.health().broker_stream_connected is False
    finally:
        rt.stop()
