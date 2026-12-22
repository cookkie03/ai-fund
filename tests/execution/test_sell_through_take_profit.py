"""A PM sell moves the bracket's take profit: it is done when that leg fills, not when the entry filled."""

from __future__ import annotations

from dataclasses import replace
from decimal import Decimal
from types import SimpleNamespace

import pytest

from bootstrap import build_test_office
from execution.order_draft import OrderDraft
from execution.risk_gate import RiskGateContext
from execution.trade_manager import TradeManager
from storage.office_db import OfficeDB
from tests.fakes.bracket_broker import FakeBracketBroker


@pytest.fixture
def sold_position(tmp_path):
    """A filled AAPL position with a PM sell waiting at 160: (flow, db, sell order id)."""
    db = OfficeDB(tmp_path / "sell.db")
    broker = FakeBracketBroker()
    flow = build_test_office(db=db, broker=broker).order_flow
    flow.trade_manager = TradeManager(db=db, broker=broker)
    position = SimpleNamespace(symbol="AAPL", quantity=10)
    flow.broker_reader = SimpleNamespace(get_positions=lambda: [position])
    ctx = RiskGateContext(
        equity=Decimal("100000"),
        cash=Decimal("50000"),
        positions={"AAPL": Decimal("1500")},
        position_quantities={"AAPL": Decimal("10")},
        sector_map={"AAPL": "Tech"},
    )
    buy = OrderDraft(
        symbol="AAPL",
        side="buy",
        quantity=Decimal("10"),
        entry=Decimal("150"),
        stop=Decimal("140"),
        take_profit=Decimal("170"),
        risk_reward=Decimal("2"),
        risk_amount=Decimal("100"),
        notional=Decimal("1500"),
    )
    bought = flow.process_accepted_order("AAPL", "BUY", buy, ctx)
    entry = broker.orders[bought.broker_order_id]
    entry.status = "filled"
    entry.filled_quantity = Decimal("10")
    entry.average_fill_price = Decimal("150")
    flow.sync_broker_orders()

    sell = replace(
        buy, side="sell", entry=Decimal("160"), stop=None, take_profit=None, risk_reward=None, risk_amount=None
    )
    sold = flow.process_accepted_order("AAPL", "SELL", sell, ctx)
    assert sold.status == "submitted"
    return flow, db, sold.order_id


def test_sync_keeps_the_trade_open_until_the_sell_really_fills(sold_position):
    flow, db, sell_id = sold_position

    flow.sync_broker_orders()

    assert flow.trade_manager.get_open_trade("AAPL") is not None
    assert db.get_order(sell_id)["status"] == "submitted"


@pytest.mark.parametrize(
    ("leg_type", "price", "sell_status"),
    [("limit", 160.0, "filled"), ("limit", 145.0, "filled"), ("stop", 140.0, "cancelled")],
)
def test_sell_is_finished_when_a_bracket_leg_closes_the_trade(sold_position, leg_type, price, sell_status):
    flow, db, sell_id = sold_position
    leg_fill = {
        "event": "fill",
        "price": price,
        "qty": 10.0,
        "timestamp": "2026-06-02T10:00:00Z",
        "order": {"id": "leg-1", "client_order_id": "leg-1", "symbol": "AAPL", "side": "sell", "type": leg_type},
    }

    flow.apply_broker_update(leg_fill)
    flow.sync_broker_orders()

    assert db.connection.execute("SELECT exit_price FROM trades").fetchone()["exit_price"] == price
    assert db.get_order(sell_id)["status"] == sell_status
