"""The halt cancels every order still working at the broker and records only what the broker confirms."""

from __future__ import annotations

from decimal import Decimal

import pytest

from storage.office_db import OfficeDB
from tests.execution.test_repeated_sells import BUY, CTX, Desk


@pytest.fixture
def desk(tmp_path) -> Desk:
    return Desk(OfficeDB(tmp_path / "halt.db"))


def _send_buy(desk):
    return desk.flow.process_accepted_order("AAPL", "BUY", BUY, CTX)


def _uncertain_buy(desk, monkeypatch, reaches_broker: bool):
    """A buy whose submission times out: it stays ``submitting`` without a broker id."""
    submit, find = desk.broker.submit_bracket, desk.broker.find_by_client_id

    def timeout(**kwargs):
        if reaches_broker:
            submit(**kwargs)
        raise ConnectionError("timeout")

    def unreadable(client_order_id):
        raise ConnectionError("timeout")

    with monkeypatch.context() as patch:
        patch.setattr(desk.broker, "submit_bracket", timeout)
        patch.setattr(desk.broker, "find_by_client_id", unreadable)
        bought = _send_buy(desk)
    assert bought.status == "submitting"
    assert desk.broker.find_by_client_id == find
    return bought


def _manual_close(desk, qty: str = "10") -> int:
    """A limit close working at the broker, as close_position leaves it: no stop and no target any more."""
    desk.broker.submit_bracket("close-aapl-1", "AAPL", "sell", Decimal(qty), Decimal("165"), None, None)
    return desk.db.insert_order(
        ticker="AAPL", side="sell",
        draft={"symbol": "AAPL", "side": "sell", "kind": "manual_close", "quantity": qty},
        draft_hash="manual", approval_status="approved", client_order_id="close-aapl-1", status="submitting",
    )


def _inbox(desk, kind: str) -> list[str]:
    return [item["text"] for item in desk.db.list_inbox() if item["kind"] == kind]


def test_a_working_buy_is_cancelled(desk):
    bought = _send_buy(desk)

    desk.flow.halt.halt()

    assert desk.broker.cancelled_orders == [bought.broker_order_id]
    assert desk.status(bought) == "cancelled"


def test_halt_without_cancelling_leaves_orders_alone_also_at_the_next_syncs(desk):
    bought = _send_buy(desk)

    desk.flow.halt.halt(cancel_open=False)
    desk.flow.sync_broker_orders()

    assert desk.broker.cancelled_orders == []
    assert desk.status(bought) == "submitted"


def test_a_cancel_that_fails_keeps_the_order_and_is_tried_again(desk, monkeypatch):
    bought = _send_buy(desk)

    def refuse(broker_order_id):
        raise ConnectionError("broker unreachable")

    with monkeypatch.context() as patch:
        patch.setattr(desk.broker, "cancel", refuse)
        desk.flow.halt.halt()
        desk.flow.sync_broker_orders()
    assert desk.status(bought) == "submitted"
    messages = _inbox(desk, "cancel_failed")
    assert len(messages) == 1  # once for each order, not at every sync
    assert bought.client_order_id in messages[0]

    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "cancelled"


def test_a_cancel_the_broker_has_not_confirmed_is_not_recorded(desk, monkeypatch):
    bought = _send_buy(desk)
    monkeypatch.setattr(desk.broker, "cancel", lambda broker_order_id: None)

    desk.flow.halt.halt()

    assert desk.status(bought) == "submitted"


def test_an_order_with_an_unknown_status_is_cancelled(desk):
    bought = _send_buy(desk)
    desk.broker.orders[bought.broker_order_id].status = "accepted_for_bidding"

    desk.flow.halt.halt()

    assert desk.status(bought) == "cancelled"


def test_an_uncertain_buy_that_reached_the_broker_is_cancelled(desk, monkeypatch):
    bought = _uncertain_buy(desk, monkeypatch, reaches_broker=True)

    desk.flow.halt.halt()

    assert desk.status(bought) == "cancelled"
    assert len(desk.broker.cancelled_orders) == 1


def test_a_buy_that_reaches_the_broker_after_the_halt_is_cancelled_at_the_next_sync(desk, monkeypatch):
    """The halt during a submission: the broker does not know the order yet."""
    bought = _uncertain_buy(desk, monkeypatch, reaches_broker=False)
    desk.flow.halt.halt()
    assert desk.status(bought) == "submitting"
    assert "not found" in _inbox(desk, "cancel_failed")[0]

    desk.broker.submit_bracket(
        bought.client_order_id, "AAPL", "buy", BUY.quantity, BUY.entry, BUY.take_profit, BUY.stop
    )
    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "cancelled"


def test_halt_arriving_while_the_broker_takes_the_order(desk, monkeypatch):
    submit = desk.broker.submit_bracket

    def submit_then_halt(**kwargs):
        desk.flow.halt.halt()
        return submit(**kwargs)

    monkeypatch.setattr(desk.broker, "submit_bracket", submit_then_halt)
    bought = _send_buy(desk)
    assert desk.status(bought) == "submitted"

    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "cancelled"


def test_a_restart_while_halted_goes_on_cancelling(desk, monkeypatch):
    bought = _uncertain_buy(desk, monkeypatch, reaches_broker=True)

    def unreadable(client_order_id):
        raise ConnectionError("network down")

    with monkeypatch.context() as patch:
        patch.setattr(desk.broker, "find_by_client_id", unreadable)
        desk.flow.halt.halt()
    assert desk.status(bought) == "submitting"

    restarted = Desk(desk.db)
    restarted.broker.orders, restarted.broker.client_map = desk.broker.orders, desk.broker.client_map
    restarted.flow.sync_broker_orders()

    assert restarted.status(bought) == "cancelled"


def test_nothing_is_cancelled_after_the_resume(desk):
    desk.flow.halt.halt()
    desk.flow.halt.resume()
    bought = _send_buy(desk)

    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "submitted"


def test_an_order_filled_before_the_cancel_is_recorded_as_filled(desk):
    bought = _send_buy(desk)
    desk.broker.fill_order(bought.broker_order_id)

    desk.flow.halt.halt()

    assert desk.broker.cancelled_orders == []
    assert desk.status(bought) == "filled"
    assert desk.last_trade()["qty"] == 10.0


def test_the_filled_part_of_a_cancelled_buy_becomes_a_trade_without_a_stop(desk):
    bought = _send_buy(desk)
    order = desk.broker.orders[bought.broker_order_id]
    order.status, order.filled_quantity, order.average_fill_price = "partially_filled", Decimal("4"), Decimal("149.5")

    desk.flow.halt.halt()
    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "cancelled"
    trade = desk.last_trade()
    assert (trade["qty"], trade["entry_price"], trade["closed_ts"]) == (4.0, 149.5, None)
    messages = _inbox(desk, "position_without_stop")
    assert len(messages) == 1
    assert "AAPL" in messages[0] and "4" in messages[0]


def test_the_stream_reports_the_cancel_of_a_partly_filled_buy(desk):
    bought = _send_buy(desk)

    desk.flow.apply_broker_update(
        {"event": "canceled", "timestamp": "2026-06-02T10:00:00Z",
         "order": {"id": bought.broker_order_id, "client_order_id": bought.client_order_id, "symbol": "AAPL",
                   "side": "buy", "type": "limit", "qty": "10", "filled_qty": "4", "filled_avg_price": "149.5"}}
    )

    assert desk.status(bought) == "cancelled"
    assert desk.last_trade()["qty"] == 4.0


def test_a_cancelled_manual_close_says_that_the_position_has_no_stop(desk):
    bought = desk.buy()
    desk.broker.orders[bought.broker_order_id].stop_loss = None  # close_position removed it
    close_id = _manual_close(desk)

    desk.flow.halt.halt()

    assert desk.db.get_order(close_id)["status"] == "cancelled"
    assert desk.last_trade()["closed_ts"] is None
    messages = _inbox(desk, "position_without_stop")
    assert len(messages) == 1
    assert "AAPL" in messages[0] and "10" in messages[0]


def test_the_sold_part_of_a_cancelled_manual_close_is_recorded(desk):
    bought = desk.buy()
    desk.broker.orders[bought.broker_order_id].stop_loss = None  # close_position removed it
    _manual_close(desk)
    order = desk.broker.find_by_client_id("close-aapl-1")
    order.status, order.filled_quantity, order.average_fill_price = "partially_filled", Decimal("3"), Decimal("165")

    desk.flow.halt.halt()

    trade = desk.last_trade()
    assert (trade["closed_qty"], trade["closed_ts"]) == (3.0, None)
    assert "7" in _inbox(desk, "position_without_stop")[0]


def test_a_portfolio_manager_sell_is_undone_and_the_stop_stays(desk):
    bought = desk.buy()
    desk.sell("160")
    sold = desk.sell("155")

    desk.flow.halt.halt()

    assert desk.broker.cancelled_orders == []
    assert desk.broker.orders[bought.broker_order_id].take_profit == Decimal("170")
    assert desk.broker.orders[bought.broker_order_id].stop_loss == Decimal("140")
    assert desk.status(sold) == "cancelled"
    assert desk.last_trade()["target_price"] == 170.0


def test_a_sell_whose_original_target_is_unknown_is_left_and_reported(desk):
    desk.buy()
    sold = desk.sell("160")
    desk.db.connection.execute(
        "UPDATE order_events SET detail_json = json_remove(detail_json, '$.original_target') "
        "WHERE event = 'tp_modified_for_sell'"
    )

    desk.flow.halt.halt()
    desk.flow.sync_broker_orders()

    assert desk.status(sold) == "submitted"
    assert desk.broker.cancelled_orders == []
    assert len(desk.broker.modified_take_profits) == 1
    assert len(_inbox(desk, "cancel_failed")) == 1


def test_a_sell_the_broker_does_not_undo_is_tried_again(desk, monkeypatch):
    bought = desk.buy()
    sold = desk.sell("160")

    def refuse(broker_order_id, take_profit):
        raise ConnectionError("network down")

    with monkeypatch.context() as patch:
        patch.setattr(desk.broker, "modify_take_profit", refuse)
        desk.flow.halt.halt()
    assert (desk.status(sold), desk.last_trade()["target_price"]) == ("submitted", 160.0)

    desk.flow.sync_broker_orders()

    assert desk.status(sold) == "cancelled"
    assert desk.broker.orders[bought.broker_order_id].take_profit == Decimal("170")


def test_the_halt_stays_on_even_if_the_broker_sync_breaks(desk, monkeypatch):
    def broken():
        raise RuntimeError("disk I/O error")

    monkeypatch.setattr(desk.flow, "_cancel_working_orders", broken)

    desk.flow.halt.halt()

    assert desk.flow.halt.is_halted()
    assert _inbox(desk, "cancel_failed")
