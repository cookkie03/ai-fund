"""Tests for OrderFlow: Risk Gate, approval queue, serialized submission, idempotency, halt."""

from __future__ import annotations

import dataclasses
from decimal import Decimal

import pytest

from execution.order_draft import OrderDraft, OrderDraftInputs, build_order_draft
from execution.order_flow import OrderFlow
from execution.order_types import BracketBroker, draft_to_dict
from execution.risk_gate import RiskGateContext, RiskGateLimits
from execution.system_halt import SystemHalt
from storage.office_db import OfficeDB
from tests.fakes.bracket_broker import FakeBracketBroker


@pytest.fixture
def db(tmp_path) -> OfficeDB:
    return OfficeDB(tmp_path / "office_test.db")


@pytest.fixture
def broker() -> FakeBracketBroker:
    return FakeBracketBroker()


@pytest.fixture
def valid_buy_draft() -> OrderDraft:
    inputs = OrderDraftInputs(
        symbol="AAPL",
        side="buy",
        current_price=Decimal("50.0"),
        atr=Decimal("3.0"),
        equity=Decimal("100000.0"),
        risk_fraction=Decimal("0.01"),
        k_entry=Decimal("0.5"),
        k_stop=Decimal("2.0"),
        k_tp=Decimal("3.0"),
    )
    return build_order_draft(inputs)


@pytest.fixture
def valid_gate_ctx() -> RiskGateContext:
    return RiskGateContext(
        equity=Decimal("100000.0"),
        cash=Decimal("50000.0"),
        positions={},
        sector_map={"AAPL": "Technology"},
        open_positions_count=0,
        limits=RiskGateLimits(),
    )


def test_bracket_broker_protocol_compliance(broker):
    """Verify FakeBracketBroker satisfies BracketBroker Protocol."""
    assert isinstance(broker, BracketBroker)


def test_order_flow_auto_approval_submits_bracket(db, broker, valid_buy_draft, valid_gate_ctx):
    """Stories 57, 63: Mode 'auto' immediately submits bracket order with limit, TP, SL."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )

    assert outcome.is_submitted
    assert outcome.status == "submitted"
    assert outcome.broker_order_id is not None
    assert outcome.order_id is not None

    # Check broker received the bracket
    broker_order = broker.get_order(outcome.broker_order_id)
    assert broker_order is not None
    assert broker_order.symbol == "AAPL"
    assert broker_order.side == "buy"
    assert broker_order.limit_price == valid_buy_draft.limit_price
    assert broker_order.take_profit == valid_buy_draft.take_profit
    assert broker_order.stop_loss == valid_buy_draft.stop

    # Check DB orders record
    db_order = db.get_order(outcome.order_id)
    assert db_order["status"] == "submitted"
    assert db_order["approval_status"] == "auto"
    assert db_order["broker_order_id"] == outcome.broker_order_id

    # Check order events
    events = db.list_order_events(outcome.order_id)
    event_names = [e["event"] for e in events]
    assert "created" in event_names
    assert "submitted" in event_names


def test_risk_gate_blocks_order_becomes_deferral(db, broker, valid_buy_draft):
    """Stories 53-55: Risk Gate blocking returns Outcome deferred with reasons."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    # Insufficient cash violates cash reserve guard
    low_cash_ctx = RiskGateContext(
        equity=Decimal("100000.0"),
        cash=Decimal("1000.0"),  # Less than min 5% reserve after buying
        positions={},
        sector_map={"AAPL": "Technology"},
        open_positions_count=0,
    )

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=low_cash_ctx
    )

    assert outcome.is_deferred
    assert outcome.status == "deferred"
    assert len(outcome.reasons) > 0
    assert any("Cash after order" in r for r in outcome.reasons)
    # Broker should not receive any order
    assert len(broker.orders) == 0


def test_order_flow_manual_approval_queue(db, broker, valid_buy_draft, valid_gate_ctx):
    """Stories 56, 58, 59, 60: Manual approval queue binds draft hash and re-runs Risk Gate."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="manual")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )

    assert outcome.is_pending
    assert outcome.status == "pending"
    order_id = outcome.order_id
    assert order_id is not None
    assert len(broker.orders) == 0

    order_in_db = db.get_order(order_id)
    assert order_in_db["approval_status"] == "pending"
    assert order_in_db["draft_hash"] == valid_buy_draft.draft_hash

    # Approve with matching draft
    approved_outcome = flow.approve(
        order_id=order_id, current_draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert approved_outcome.is_submitted
    assert len(broker.orders) == 1

    # Order in DB is now approved and submitted
    updated_order = db.get_order(order_id)
    assert updated_order["approval_status"] == "approved"
    assert updated_order["status"] == "submitted"


def test_manual_approval_fails_if_draft_hash_changed(db, broker, valid_buy_draft, valid_gate_ctx):
    """Story 59: Approval fails if the draft hash changed."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="manual")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    order_id = outcome.order_id

    # Create modified draft with different k_tp
    modified_inputs = OrderDraftInputs(
        symbol="AAPL",
        side="buy",
        current_price=Decimal("50.0"),
        atr=Decimal("3.0"),
        equity=Decimal("100000.0"),
        risk_fraction=Decimal("0.01"),
        k_entry=Decimal("0.5"),
        k_stop=Decimal("2.0"),
        k_tp=Decimal("4.0"),  # Changed
    )
    modified_draft = build_order_draft(modified_inputs)
    assert modified_draft.draft_hash != valid_buy_draft.draft_hash

    appr_outcome = flow.approve(
        order_id=order_id, current_draft=modified_draft, ctx=valid_gate_ctx
    )
    assert appr_outcome.is_deferred
    assert "Draft hash changed" in appr_outcome.reasons
    assert len(broker.orders) == 0

    # DB order is rejected
    db_order = db.get_order(order_id)
    assert db_order["approval_status"] == "rejected"


def test_manual_approval_reruns_risk_gate_with_fresh_portfolio(
    db, broker, valid_buy_draft, valid_gate_ctx
):
    """Story 60: Risk gate is re-run at approval time with fresh portfolio context."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="manual")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    order_id = outcome.order_id

    # In the meantime, portfolio changed: max open positions reached
    stale_ctx = RiskGateContext(
        equity=Decimal("100000.0"),
        cash=Decimal("50000.0"),
        positions={},
        sector_map={"AAPL": "Technology"},
        open_positions_count=30,  # Max allowed is 30
        limits=RiskGateLimits(max_open_positions=30),
    )

    appr_outcome = flow.approve(order_id=order_id, current_draft=valid_buy_draft, ctx=stale_ctx)
    assert appr_outcome.is_deferred
    assert any("Max open positions reached" in r for r in appr_outcome.reasons)
    assert len(broker.orders) == 0


def test_reject_order(db, broker, valid_buy_draft, valid_gate_ctx):
    """Story 62: User rejection records reason and marks order rejected/deferred."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="manual")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    order_id = outcome.order_id

    reject_outcome = flow.reject(order_id, reason="Too volatile")
    assert reject_outcome.is_deferred
    assert "Too volatile" in reject_outcome.reasons

    db_order = db.get_order(order_id)
    assert db_order["approval_status"] == "rejected"

    events = db.list_order_events(order_id)
    assert any(e["event"] == "rejected" for e in events)

    # Story 62: PM chat receives Auto-deferred with rejection reason
    pm_chat_id = db.get_or_create_chat("portfolio_manager", "AAPL")
    msgs = db.list_messages(pm_chat_id)
    assert any("Auto-deferred:" in m["text"] and "Too volatile" in m["text"] for m in msgs)


def test_expire_pending_at_end_of_session(db, broker, valid_buy_draft, valid_gate_ctx):
    """Stories 61, 117: Pending orders expire at end of session and add inbox entry."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="manual")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    order_id = outcome.order_id

    expired = flow.expire_pending(now="2026-11-18T16:00:00Z")
    assert order_id in expired

    db_order = db.get_order(order_id)
    assert db_order["approval_status"] == "expired"
    assert db_order["status"] == "expired"

    # Inbox entry created
    inbox_items = db.list_inbox()
    assert any(
        item["kind"] == "order_expired" and "AAPL" in item["text"] for item in inbox_items
    )


def test_idempotency_with_client_order_id(db, broker, valid_buy_draft, valid_gate_ctx):
    """Story 67: If client_order_id already exists on broker, reconcile without duplicate submit."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    cid = "test-cid-aapl-001"
    # Pre-populate order on broker
    existing_broker_id = broker.submit_bracket(
        client_order_id=cid,
        symbol="AAPL",
        side="buy",
        qty=Decimal("10"),
        limit_price=Decimal("148.0"),
        take_profit=Decimal("155.0"),
        stop_loss=Decimal("142.0"),
    )

    initial_orders_count = len(broker.orders)

    outcome = flow.process_accepted_order(
        ticker="AAPL",
        action="accept",
        draft=valid_buy_draft,
        ctx=valid_gate_ctx,
        client_order_id=cid,
    )

    assert outcome.is_submitted
    assert outcome.broker_order_id == existing_broker_id
    # No new order created on broker
    assert len(broker.orders) == initial_orders_count

    # Check reconciled event in DB
    events = db.list_order_events(outcome.order_id)
    assert any(e["event"] == "reconciled" for e in events)


def test_order_accepted_while_market_closed_submits_immediately(
    db, broker, valid_buy_draft, valid_gate_ctx
):
    """Story 65 (revised): Alpaca accepts DAY limit/bracket orders at any time,
    so an order accepted while the market is closed is submitted to the broker
    immediately (the broker holds it until the next session), never queued locally."""
    broker.market_open = False
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )

    assert outcome.is_submitted
    assert outcome.status == "submitted"
    assert outcome.broker_order_id is not None
    assert len(broker.orders) == 1

    db_order = db.get_order(outcome.order_id)
    assert db_order["status"] == "submitted"
    assert db_order["broker_order_id"] == outcome.broker_order_id
    events = db.list_order_events(outcome.order_id)
    assert "queued" not in [e["event"] for e in events]
    assert "submitted" in [e["event"] for e in events]


def test_release_queued_submits_regardless_of_market_state(
    db, broker, valid_buy_draft, valid_gate_ctx
):
    """Legacy queued orders must be released even when the clock says market
    is closed / next_open is tomorrow: the broker queues them until open."""
    broker.market_open = False
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    # Accept an order while market closed: it goes straight to the broker.
    first = flow.process_accepted_order(
        ticker="MSFT", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert first.is_submitted

    # Simulate a legacy order that was left in 'queued' (e.g. from before the fix).
    legacy_id = db.insert_order(
        ticker="MSFT",
        side="buy",
        draft=draft_to_dict(valid_buy_draft),
        draft_hash=valid_buy_draft.draft_hash,
        approval_status="auto",
        client_order_id="ord-legacy-msft-buy-legacy",
        status="queued",
    )

    # Market still closed -> release_queued must still submit it.
    released = flow.release_queued()
    assert len(released) == 1
    assert released[0].is_submitted
    assert released[0].order_id == legacy_id
    assert len(broker.orders) == 2  # first + legacy
    assert db.get_order(legacy_id)["status"] == "submitted"


def test_release_queued_deduplicates_duplicates(db, broker, valid_buy_draft):
    """Two queued duplicates (same ticker+side+draft_hash) -> exactly one broker
    submit, older marked superseded."""
    broker.market_open = False
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    draft_dict = draft_to_dict(valid_buy_draft)
    oid1 = db.insert_order(
        ticker="MSFT", side="buy", draft=draft_dict, draft_hash=valid_buy_draft.draft_hash,
        approval_status="auto", client_order_id="cid-msft-1", status="queued",
    )
    oid2 = db.insert_order(
        ticker="MSFT", side="buy", draft=draft_dict, draft_hash=valid_buy_draft.draft_hash,
        approval_status="auto", client_order_id="cid-msft-2", status="queued",
    )
    assert oid2 > oid1  # oid2 is the newest

    released = flow.release_queued()
    assert len(released) == 1
    assert released[0].is_submitted
    assert released[0].order_id == oid2
    assert len(broker.orders) == 1  # exactly one broker submit

    # Older marked superseded
    assert db.get_order(oid1)["status"] == "superseded"
    assert any(e["event"] == "superseded" for e in db.list_order_events(oid1))
    # Newest submitted
    assert db.get_order(oid2)["status"] == "submitted"


def test_second_accept_same_draft_is_idempotent(db, broker, valid_buy_draft, valid_gate_ctx):
    """Second accept with the same draft_hash while the first is active: no new
    order, no second broker call; returns the existing order."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    first = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert first.is_submitted
    n_orders = len(broker.orders)

    second = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert second.is_submitted
    assert second.order_id == first.order_id
    assert second.broker_order_id == first.broker_order_id
    assert len(broker.orders) == n_orders  # no second broker call


def test_second_accept_different_draft_replaces_old(
    db, broker, valid_buy_draft, valid_gate_ctx
):
    """Second accept with a different draft: old cancelled at broker + superseded,
    new submitted."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    first = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert first.is_submitted
    old_id = first.order_id
    old_broker_id = first.broker_order_id

    modified_inputs = OrderDraftInputs(
        symbol="AAPL", side="buy", current_price=Decimal("50.0"), atr=Decimal("3.0"),
        equity=Decimal("100000.0"), risk_fraction=Decimal("0.01"),
        k_entry=Decimal("0.5"), k_stop=Decimal("2.0"), k_tp=Decimal("4.0"),
    )
    modified_draft = build_order_draft(modified_inputs)
    assert modified_draft.draft_hash != valid_buy_draft.draft_hash

    second = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=modified_draft, ctx=valid_gate_ctx
    )
    assert second.is_submitted
    assert second.order_id != old_id
    assert second.broker_order_id != old_broker_id

    # Old cancelled at broker
    assert old_broker_id in broker.cancelled_orders
    # Old marked superseded locally, event references the new order
    assert db.get_order(old_id)["status"] == "superseded"
    assert any(e["event"] == "superseded" for e in db.list_order_events(old_id))
    # New submitted
    assert db.get_order(second.order_id)["status"] == "submitted"
    assert len(broker.orders) == 2  # old (cancelled) + new


def test_second_accept_partially_filled_old_deferred(
    db, broker, valid_buy_draft, valid_gate_ctx
):
    """Old order partially filled -> new order deferred, old untouched."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    first = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert first.is_submitted
    old_id = first.order_id
    old_broker_id = first.broker_order_id

    # Partially fill the old order at the broker.
    broker.fill_order(
        old_broker_id, fill_price=valid_buy_draft.entry, fill_qty=Decimal("5")
    )
    assert broker.get_order(old_broker_id).filled_quantity == Decimal("5")

    modified_inputs = OrderDraftInputs(
        symbol="AAPL", side="buy", current_price=Decimal("50.0"), atr=Decimal("3.0"),
        equity=Decimal("100000.0"), risk_fraction=Decimal("0.01"),
        k_entry=Decimal("0.5"), k_stop=Decimal("2.0"), k_tp=Decimal("4.0"),
    )
    modified_draft = build_order_draft(modified_inputs)

    second = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=modified_draft, ctx=valid_gate_ctx
    )
    assert second.is_deferred
    assert second.status == "deferred"
    assert second.order_id == old_id  # identifies the blocking old order
    assert "partially filled" in "; ".join(second.reasons).lower()
    # No new order created (broker unchanged)
    assert len(broker.orders) == 1
    # Old untouched: not superseded, not cancelled at broker
    assert db.get_order(old_id)["status"] == "submitted"
    assert old_broker_id not in broker.cancelled_orders


def test_second_accept_unknown_broker_state_deferred(
    db, broker, valid_buy_draft, valid_gate_ctx, monkeypatch
):
    """Broker state of the old order unreadable -> new order deferred, old untouched."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")
    first = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    old_id, old_broker_id = first.order_id, first.broker_order_id

    def unreadable(_order_id):
        raise ConnectionError("broker unreachable")

    monkeypatch.setattr(broker, "get_order", unreadable)
    modified_draft = build_order_draft(
        OrderDraftInputs(
            symbol="AAPL", side="buy", current_price=Decimal("50.0"), atr=Decimal("3.0"),
            equity=Decimal("100000.0"), risk_fraction=Decimal("0.01"),
            k_entry=Decimal("0.5"), k_stop=Decimal("2.0"), k_tp=Decimal("4.0"),
        )
    )

    second = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=modified_draft, ctx=valid_gate_ctx
    )

    assert second.is_deferred
    assert "unknown" in "; ".join(second.reasons).lower()
    assert len(broker.orders) == 1
    assert db.get_order(old_id)["status"] == "submitted"
    assert old_broker_id not in broker.cancelled_orders


def test_system_halt_blocks_orders_and_cancels_open(db, broker, valid_buy_draft, valid_gate_ctx):
    """Stories 114-116: Halt blocks order sending and cancels open orders."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    # First submit an order while open
    outcome1 = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert outcome1.is_submitted
    b_id = outcome1.broker_order_id

    # Halt the system
    flow.halt(cancel_open=True)

    halt_obj = SystemHalt(db, broker)
    assert halt_obj.is_halted()

    # Verify previous open order was cancelled on broker and DB
    assert b_id in broker.cancelled_orders
    order_in_db = db.get_order(outcome1.order_id)
    assert order_in_db["status"] == "cancelled"

    # Inbox entry for halt
    inbox_items = db.list_inbox()
    assert any(item["kind"] == "halt" for item in inbox_items)

    # New order during halt is blocked
    outcome2 = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert outcome2.is_deferred
    assert any("halted" in r.lower() for r in outcome2.reasons)

    # Resume trading
    flow.resume()
    assert not halt_obj.is_halted()

    outcome3 = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert outcome3.is_submitted


def test_sell_on_open_position_moves_tp(db, broker, valid_buy_draft, valid_gate_ctx):
    """Stories 68, 69: Sell on open position moves TP of open bracket to sell limit price."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")

    # 1. Buy order executes
    buy_outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    broker_order_id = buy_outcome.broker_order_id

    # 2. Sell draft on open position
    sell_inputs = OrderDraftInputs(
        symbol="AAPL",
        side="sell",
        current_price=Decimal("55.0"),
        atr=Decimal("3.0"),
        equity=Decimal("100000.0"),
        risk_fraction=Decimal("0.01"),
        k_entry=Decimal("0.5"),
        position_quantity=valid_buy_draft.quantity,
    )
    sell_draft = build_order_draft(sell_inputs)

    # Context with held position
    sell_gate_ctx = RiskGateContext(
        equity=Decimal("100000.0"),
        cash=Decimal("50000.0"),
        positions={"AAPL": Decimal("8051.0")},
        position_quantities={"AAPL": valid_buy_draft.quantity},
        sector_map={"AAPL": "Technology"},
        open_positions_count=1,
    )

    sell_outcome = flow.process_accepted_order(
        ticker="AAPL", action="sell", draft=sell_draft, ctx=sell_gate_ctx
    )

    assert sell_outcome.is_submitted
    assert sell_outcome.broker_order_id == broker_order_id

    # Broker TP was modified to sell limit price
    assert len(broker.modified_take_profits) == 1
    mod_id, new_tp = broker.modified_take_profits[0]
    assert mod_id == broker_order_id
    assert new_tp == sell_draft.limit_price


def _bought_position(db, broker, buy_draft, ctx):
    """A filled entry bracket, and a function that sends a PM sell of it at ``price``."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")
    bracket_id = flow.process_accepted_order("AAPL", "accept", buy_draft, ctx).broker_order_id
    broker.fill_order(bracket_id)
    held = dataclasses.replace(
        ctx, positions={"AAPL": Decimal("8051.0")}, position_quantities={"AAPL": buy_draft.quantity},
        open_positions_count=1,
    )

    def sell(price: str):
        draft = build_order_draft(
            OrderDraftInputs(
                symbol="AAPL", side="sell", current_price=Decimal(price), atr=Decimal("3.0"),
                equity=Decimal("100000.0"), risk_fraction=Decimal("0.01"), k_entry=Decimal("0.5"),
                position_quantity=buy_draft.quantity,
            )
        )
        return flow.process_accepted_order("AAPL", "sell", draft, held), draft

    return flow, bracket_id, sell


def test_a_second_sell_moves_the_take_profit_again(db, broker, valid_buy_draft, valid_gate_ctx):
    _, bracket_id, sell = _bought_position(db, broker, valid_buy_draft, valid_gate_ctx)
    first, _ = sell("55.0")

    second, draft = sell("53.0")

    assert second.status == "submitted", second.reasons
    assert broker.modified_take_profits[-1] == (bracket_id, draft.limit_price)
    assert db.get_order(first.order_id)["status"] == "superseded"
    assert db.get_order(second.order_id)["status"] == "submitted"
    assert broker.cancelled_orders == []  # the bracket still protects the position


def test_the_same_sell_twice_changes_the_broker_once(db, broker, valid_buy_draft, valid_gate_ctx):
    _, _, sell = _bought_position(db, broker, valid_buy_draft, valid_gate_ctx)
    first, _ = sell("55.0")

    again, _ = sell("55.0")

    assert again.order_id == first.order_id
    assert len(broker.modified_take_profits) == 1


def test_the_same_sell_on_a_new_position_moves_the_new_bracket(db, broker, valid_buy_draft, valid_gate_ctx):
    flow, old_bracket, sell = _bought_position(db, broker, valid_buy_draft, valid_gate_ctx)
    sell("55.0")
    db.connection.execute("UPDATE orders SET status = 'filled' WHERE side = 'buy'")  # first position closed
    new_bracket = flow.process_accepted_order("AAPL", "accept", valid_buy_draft, valid_gate_ctx).broker_order_id
    broker.fill_order(new_bracket)

    outcome, _ = sell("55.0")

    assert new_bracket != old_bracket
    assert outcome.broker_order_id == new_bracket
    assert broker.modified_take_profits[-1][0] == new_bracket


def test_a_sell_the_broker_refuses_leaves_the_earlier_one_in_place(db, broker, valid_buy_draft, valid_gate_ctx):
    _, _, sell = _bought_position(db, broker, valid_buy_draft, valid_gate_ctx)
    first, _ = sell("55.0")

    def refuse(broker_order_id, take_profit):
        raise RuntimeError("order is not replaceable")

    broker.modify_take_profit = refuse
    second, _ = sell("53.0")

    assert second.status == "deferred"
    assert any("not replaceable" in reason for reason in second.reasons)
    assert db.get_order(second.order_id)["status"] == "deferred"
    assert db.get_order(first.order_id)["status"] == "submitted"


class _RejectingBroker(FakeBracketBroker):
    def submit_bracket(self, *args, **kwargs) -> str:
        from alpaca.common.exceptions import APIError
        from requests import HTTPError, Response

        response = Response()
        response.status_code = 422
        raise APIError('sub-penny increment', HTTPError(response=response))


def test_broker_error_rejects_order_instead_of_leaving_it_pending(
    db, valid_buy_draft, valid_gate_ctx
):
    """A broker failure must not leave the order pending nor raise out of the flow."""
    flow = OrderFlow(db=db, broker=_RejectingBroker(), approval_mode="auto")

    outcome = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )

    assert outcome.status == "rejected"
    assert outcome.order_id is not None
    assert any("sub-penny" in reason for reason in outcome.reasons)
    assert db.get_order(outcome.order_id)["status"] == "rejected"
    events = [e["event"] for e in db.list_order_events(outcome.order_id)]
    assert "broker_error" in events


def test_untyped_submit_error_is_not_an_explicit_rejection(db, valid_buy_draft, valid_gate_ctx):
    broker = FakeBracketBroker()

    def submit(**kwargs):
        raise RuntimeError("invalid upstream response")

    broker.submit_bracket = submit
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")
    assert flow.process_accepted_order("AAPL", "accept", valid_buy_draft, valid_gate_ctx).status == "submitting"


def test_sync_broker_orders_marks_cancelled_and_filled(db, broker, valid_buy_draft, valid_gate_ctx):
    """Orders cancelled/filled at the broker are reflected locally."""
    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")
    out = flow.process_accepted_order(
        ticker="AAPL", action="accept", draft=valid_buy_draft, ctx=valid_gate_ctx
    )
    assert flow.sync_broker_orders() == []  # still submitted at the broker

    broker.orders[out.broker_order_id].status = "canceled"
    assert flow.sync_broker_orders() == [out.order_id]
    assert db.get_order(out.order_id)["status"] == "cancelled"
    assert "reconciled" in [e["event"] for e in db.list_order_events(out.order_id)]
    assert flow.sync_broker_orders() == []  # idempotent


class _OpenOrdersDownBroker(FakeBracketBroker):
    def get_open_orders(self, symbol=None):
        raise ConnectionError("broker unreachable")


def test_sell_is_deferred_with_the_real_reason_when_open_orders_cannot_be_read(db):
    """An unreadable open-orders list defers the sell and says why; it never raises out of the flow."""
    flow = OrderFlow(db=db, broker=_OpenOrdersDownBroker(), approval_mode="auto")
    sell_draft = build_order_draft(
        OrderDraftInputs(
            symbol="AAPL", side="sell", current_price=Decimal("55.0"), atr=Decimal("3.0"),
            equity=Decimal("100000.0"), risk_fraction=Decimal("0.01"), k_entry=Decimal("0.5"),
            position_quantity=Decimal("10"),
        )
    )
    ctx = RiskGateContext(
        equity=Decimal("100000.0"), cash=Decimal("50000.0"), positions={"AAPL": Decimal("550")},
        position_quantities={"AAPL": Decimal("10")}, sector_map={"AAPL": "Technology"}, open_positions_count=1,
    )

    outcome = flow.process_accepted_order(ticker="AAPL", action="sell", draft=sell_draft, ctx=ctx)

    assert outcome.status == "deferred"
    assert any("broker unreachable" in r for r in outcome.reasons)


def test_buy_without_stop_is_deferred_and_never_reaches_the_broker(db, broker, valid_buy_draft, valid_gate_ctx):

    flow = OrderFlow(db=db, broker=broker, approval_mode="auto")
    draft = dataclasses.replace(valid_buy_draft, stop=None)

    outcome = flow.process_accepted_order(ticker="AAPL", action="accept", draft=draft, ctx=valid_gate_ctx)

    assert outcome.status == "deferred"
    assert any("stop and a take profit" in r for r in outcome.reasons)
    assert broker.orders == {}
