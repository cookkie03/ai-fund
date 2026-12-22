"""Orders stay valid until cancelled (GTC): unfilled buys end at the ticker's check, missing stops are reported."""

from __future__ import annotations

from decimal import Decimal
from types import SimpleNamespace

import pytest

from storage.office_db import OfficeDB
from tests.execution.test_repeated_sells import BUY, CTX, Desk


@pytest.fixture
def desk(tmp_path) -> Desk:
    return Desk(OfficeDB(tmp_path / "gtc.db"))


def _old_buy(desk):
    """A buy sent on Monday 1 June and still working."""
    bought = desk.flow.process_accepted_order("AAPL", "BUY", BUY, CTX)
    desk.db.connection.execute(
        "UPDATE orders SET created_ts = '2026-06-01T15:00:00Z' WHERE id = ?", (bought.order_id,)
    )
    return bought


def _check(desk, when: str, ticker: str = "AAPL", source: str = "agent") -> int:
    return desk.db.enqueue_scheduled_task(
        agent="portfolio_manager", chat=ticker, when_ts=when, source=source, reason="Next check"
    )


def _sync_with_stop_check(desk) -> None:
    """A broker sync late enough to look at the stops again."""
    desk.flow._stops_checked_at = None
    desk.flow.sync_broker_orders()


def _warnings(desk) -> list[str]:
    return [item["text"] for item in desk.db.list_inbox() if item["kind"] == "position_without_stop"]


def test_an_unfilled_buy_is_cancelled_when_the_check_of_its_ticker_is_due(desk):
    bought = _old_buy(desk)
    _check(desk, "2026-06-03T00:00:00Z")

    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "cancelled"
    assert desk.broker.cancelled_orders == [bought.broker_order_id]


@pytest.mark.parametrize(
    ("when", "ticker", "source"),
    [
        ("2999-01-01T00:00:00Z", "AAPL", "agent"),  # not due yet
        ("2026-05-29T00:00:00Z", "AAPL", "agent"),  # the check that led to this buy
        ("2026-06-03T00:00:00Z", "MSFT", "agent"),
        ("2026-06-03T00:00:00Z", "AAPL", "alert_price"),
    ],
)
def test_other_tasks_do_not_end_the_buy(desk, when, ticker, source):
    bought = _old_buy(desk)
    _check(desk, when, ticker, source)

    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "submitted"


def test_the_check_leaves_filled_buys_and_sells_alone(desk):
    bought = desk.buy()
    sold = desk.sell("160")
    desk.db.connection.execute("UPDATE orders SET created_ts = '2026-06-01T15:00:00Z'")
    _check(desk, "2026-06-03T00:00:00Z")

    desk.flow.sync_broker_orders()

    assert desk.broker.cancelled_orders == []
    assert (desk.status(bought), desk.status(sold)) == ("filled", "submitted")


def test_a_buy_the_broker_does_not_cancel_is_tried_again_and_reported_once(desk, monkeypatch):
    bought = _old_buy(desk)
    _check(desk, "2026-06-03T00:00:00Z")

    def unreadable(broker_order_id):
        raise ConnectionError("network down")

    with monkeypatch.context() as patch:
        patch.setattr(desk.broker, "get_order", unreadable)
        desk.flow.sync_broker_orders()
        desk.flow.sync_broker_orders()
    assert desk.status(bought) == "submitted"
    assert len([i for i in desk.db.list_inbox() if i["kind"] == "cancel_failed"]) == 1

    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "cancelled"


def test_the_filled_part_stays_in_the_trade_with_one_warning(desk):
    bought = _old_buy(desk)
    _check(desk, "2026-06-03T00:00:00Z")
    order = desk.broker.orders[bought.broker_order_id]
    order.status, order.filled_quantity, order.average_fill_price = "partially_filled", Decimal("4"), Decimal("149")

    desk.flow.sync_broker_orders()
    desk.flow.sync_broker_orders()

    assert desk.status(bought) == "cancelled"
    assert desk.last_trade()["qty"] == 4.0
    assert len(_warnings(desk)) == 1


def test_no_warning_while_the_stop_is_live(desk):
    desk.buy()
    _sync_with_stop_check(desk)

    assert _warnings(desk) == []


def test_an_expired_stop_is_reported_once_and_again_only_after_it_came_back(desk):
    bought = desk.buy()
    bracket = desk.broker.orders[bought.broker_order_id]

    bracket.stop_loss = None  # the exits expired
    _sync_with_stop_check(desk)
    _sync_with_stop_check(desk)
    restarted = Desk(desk.db)
    restarted.broker.orders = desk.broker.orders
    restarted.flow.sync_broker_orders()

    assert len(_warnings(desk)) == 1
    assert "10 shares of AAPL" in _warnings(desk)[0]

    bracket.stop_loss = Decimal("140")
    _sync_with_stop_check(desk)
    bracket.stop_loss = None
    _sync_with_stop_check(desk)

    assert len(_warnings(desk)) == 2


def test_nothing_is_said_about_the_stop_when_the_broker_cannot_be_read(desk, monkeypatch):
    desk.buy()

    def unreadable(*args):
        raise ConnectionError("network down")

    with monkeypatch.context() as patch:
        patch.setattr(desk.broker, "live_stop_quantity", unreadable)
        _sync_with_stop_check(desk)
    desk.broker.orders["b_ord_0001"].stop_loss = None
    monkeypatch.setattr(desk.flow, "broker_reader", SimpleNamespace(get_positions=unreadable))
    _sync_with_stop_check(desk)

    assert _warnings(desk) == []


def test_a_position_closed_at_the_broker_gives_no_warning(desk):
    bought = desk.buy()
    desk.broker.orders[bought.broker_order_id].stop_loss = None
    desk.flow.broker_reader = SimpleNamespace(get_positions=lambda: [])

    _sync_with_stop_check(desk)

    assert desk.last_trade()["closed_ts"] is not None
    assert _warnings(desk) == []


def test_a_manual_close_at_work_is_not_a_missing_stop_but_a_failed_one_is(desk):
    bought = desk.buy()
    desk.broker.orders[bought.broker_order_id].stop_loss = None  # close_position removed it
    desk.broker.submit_bracket("close-aapl-1", "AAPL", "sell", Decimal("10"), Decimal("165"), None, None)
    close_id = desk.db.insert_order(
        ticker="AAPL", side="sell", draft={"side": "sell", "kind": "manual_close", "quantity": "10"},
        draft_hash="manual", approval_status="approved", client_order_id="close-aapl-1", status="submitting",
    )
    _sync_with_stop_check(desk)
    assert _warnings(desk) == []

    # The same close, but the sale never reached the broker.
    desk.broker.client_map.pop("close-aapl-1")
    desk.db.connection.execute(
        "UPDATE orders SET status = 'submitting', broker_order_id = NULL WHERE id = ?", (close_id,)
    )
    _sync_with_stop_check(desk)
    assert len(_warnings(desk)) == 1


def test_the_stops_are_read_at_most_every_five_minutes(desk, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr("execution.position_stops.time.monotonic", lambda: clock[0])
    desk.buy()
    reads = []
    read = desk.broker.live_stop_quantity
    monkeypatch.setattr(desk.broker, "live_stop_quantity", lambda order_id: reads.append(order_id) or read(order_id))

    clock[0] += 299
    desk.flow.sync_broker_orders()
    assert reads == []

    clock[0] += 1
    desk.flow.sync_broker_orders()
    assert len(reads) == 1

    desk.flow.halt.halt()
    assert len(reads) == 2
