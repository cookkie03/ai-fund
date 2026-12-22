"""Distinction between network timeout (submitting) and explicit broker rejection (rejected)."""

from __future__ import annotations

from decimal import Decimal
from unittest.mock import MagicMock

import pytest

from bootstrap import build_test_office
from brokers.models import BrokerError
from execution.order_draft import OrderDraft
from execution.risk_gate import RiskGateContext
from storage.office_db import OfficeDB
from tests.fakes.bracket_broker import FakeBracketBroker


def _make_ctx() -> RiskGateContext:
    return RiskGateContext(
        equity=Decimal("100000"),
        cash=Decimal("50000"),
        positions={},
        sector_map={"AAPL": "technology"},
    )


def _make_draft() -> OrderDraft:
    return OrderDraft(
        symbol="AAPL",
        side="buy",
        quantity=Decimal("10"),
        entry=Decimal("150.0"),
        stop=Decimal("140.0"),
        take_profit=Decimal("170.0"),
        risk_reward=Decimal("2.0"),
        risk_amount=Decimal("100.0"),
        notional=Decimal("1500.0"),
    )


def test_network_timeout_found_immediately_by_client_id(tmp_path):
    """If submit_bracket times out but find_by_client_id finds it immediately, order is submitted."""
    db = OfficeDB(tmp_path / "n2_found.db")
    fake_broker = FakeBracketBroker()

    # submit_bracket saves order in fake broker then raises TimeoutError
    orig_submit = fake_broker.submit_bracket

    def _submit_with_timeout(**kwargs):
        orig_submit(**kwargs)
        raise TimeoutError("Gateway timeout on response")

    fake_broker.submit_bracket = MagicMock(side_effect=_submit_with_timeout)

    office = build_test_office(db=db, broker=fake_broker, approval_mode="auto")
    outcome = office.order_flow.process_accepted_order(
        ticker="AAPL",
        action="BUY",
        draft=_make_draft(),
        ctx=_make_ctx(),
        client_order_id="cid_n2_immediate",
    )

    # find_by_client_id found the order immediately!
    assert outcome.status == "submitted"
    assert outcome.broker_order_id == fake_broker.client_map["cid_n2_immediate"]
    saved = db.get_order(outcome.order_id)
    assert saved["status"] == "submitted"
    assert saved["broker_order_id"] == fake_broker.client_map["cid_n2_immediate"]


def test_network_timeout_broker_unreachable_stays_submitting_then_reconciled(tmp_path):
    """If submit_bracket times out and broker is unreachable, order stays submitting until sync."""
    db = OfficeDB(tmp_path / "n2_unreachable.db")
    fake_broker = FakeBracketBroker()

    # Pre-populate broker order as if broker created it before disconnect
    fake_broker.client_map["cid_n2_reconcile"] = "b_n2_reconcile"
    fake_broker.orders["b_n2_reconcile"] = MagicMock(
        broker_order_id="b_n2_reconcile",
        id="b_n2_reconcile",
        status="submitted",
        symbol="AAPL",
        side="buy",
    )

    # During submit: submit raises Timeout AND find_by_client_id fails with ConnectionError
    fake_broker.submit_bracket = MagicMock(side_effect=TimeoutError("Timeout"))
    fake_broker.find_by_client_id = MagicMock(side_effect=ConnectionError("Broker offline"))

    office = build_test_office(db=db, broker=fake_broker, approval_mode="auto")
    outcome = office.order_flow.process_accepted_order(
        ticker="AAPL",
        action="BUY",
        draft=_make_draft(),
        ctx=_make_ctx(),
        client_order_id="cid_n2_reconcile",
    )

    # Stays submitting!
    assert outcome.status == "submitting"
    saved = db.get_order(outcome.order_id)
    assert saved["status"] == "submitting"
    assert saved["broker_order_id"] is None

    # Now broker comes back online: restore find_by_client_id
    fake_broker.find_by_client_id = MagicMock(return_value=fake_broker.orders["b_n2_reconcile"])
    fake_broker.get_order = MagicMock(return_value=fake_broker.orders["b_n2_reconcile"])

    # Reconciliation runs
    office.order_flow.sync_broker_orders()

    saved_after = db.get_order(outcome.order_id)
    assert saved_after["status"] == "submitted"
    assert saved_after["broker_order_id"] == "b_n2_reconcile"


def test_explicit_broker_rejection_marks_rejected(tmp_path):
    """If broker explicitly rejects order (4xx / BrokerError), order is marked rejected."""
    db = OfficeDB(tmp_path / "n2_rejection.db")
    fake_broker = FakeBracketBroker()

    # Explicit 422 BrokerError
    fake_broker.submit_bracket = MagicMock(
        side_effect=BrokerError("invalid_order", status_code=422)
    )

    office = build_test_office(db=db, broker=fake_broker, approval_mode="auto")
    outcome = office.order_flow.process_accepted_order(
        ticker="AAPL",
        action="BUY",
        draft=_make_draft(),
        ctx=_make_ctx(),
        client_order_id="cid_n2_reject",
    )

    assert outcome.status == "rejected"
    saved = db.get_order(outcome.order_id)
    assert saved["status"] == "rejected"


@pytest.mark.parametrize("broker_status", ["accepted", "new", "partially_filled"])
def test_order_found_after_submit_error_is_stored_with_a_local_status(tmp_path, broker_status):
    """The broker's own words never reach orders.status: the queries on live orders would miss them."""
    db = OfficeDB(tmp_path / "found.db")
    broker = FakeBracketBroker()
    orig_submit = broker.submit_bracket

    def submit_then_time_out(**kwargs):
        broker_id = orig_submit(**kwargs)
        broker.orders[broker_id].status = broker_status
        raise TimeoutError("Gateway timeout on response")

    broker.submit_bracket = submit_then_time_out
    flow = build_test_office(db=db, broker=broker, approval_mode="auto").order_flow

    outcome = flow.process_accepted_order("AAPL", "BUY", _make_draft(), _make_ctx(), "cid_found")

    assert db.get_order(outcome.order_id)["status"] == "submitted"
    assert flow._find_active_order("AAPL", "buy")["id"] == outcome.order_id


def test_order_already_filled_at_the_broker_before_submit_opens_its_trade(tmp_path):
    """An order found already filled stays submitted until the sync records the fill and the trade."""
    db = OfficeDB(tmp_path / "already_filled.db")
    broker = FakeBracketBroker()
    draft = _make_draft()
    broker_id = broker.submit_bracket(
        "cid_filled", "AAPL", "buy", draft.quantity, draft.entry, draft.take_profit, draft.stop
    )
    broker.orders[broker_id].status = "filled"
    broker.orders[broker_id].filled_quantity = draft.quantity
    broker.orders[broker_id].average_fill_price = draft.entry
    flow = build_test_office(db=db, broker=broker, approval_mode="auto").order_flow

    outcome = flow.process_accepted_order("AAPL", "BUY", draft, _make_ctx(), "cid_filled")
    assert flow.sync_broker_orders() == [outcome.order_id]

    assert db.get_order(outcome.order_id)["status"] == "filled"
    trade = db.connection.execute("SELECT entry_order_id FROM trades").fetchone()
    assert trade["entry_order_id"] == outcome.order_id
