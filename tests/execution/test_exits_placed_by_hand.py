"""The trades follow the broker: stops placed by hand count, and the shares are those of the entry order (#165)."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from decimal import Decimal
from types import SimpleNamespace

import pytest

from execution.broker_adapters import AlpacaBracketAdapter
from execution.order_types import LiveExits
from runtime.portfolio import open_positions
from runtime.portfolio_handlers import _with_live_exits
from storage.office_db import OfficeDB
from tests.execution.test_repeated_sells import Desk


@pytest.fixture
def desk(tmp_path) -> Desk:
    return Desk(OfficeDB(tmp_path / "hand.db"))


def _check(desk) -> None:
    desk.flow._stops_checked_at = None
    desk.flow.sync_broker_orders()


def _warnings(desk) -> list[str]:
    return [item["text"] for item in desk.db.list_inbox() if item["kind"] == "position_without_stop"]


def _bought_without_stop(desk):
    bought = desk.buy()
    desk.broker.orders[bought.broker_order_id].stop_loss = None  # the bracket's stop expired
    return bought


def test_a_stop_placed_by_hand_protects_the_trade_and_gives_it_its_levels(desk):
    _bought_without_stop(desk)
    desk.broker.hand_placed = {"AAPL": LiveExits(Decimal(10), Decimal(135), Decimal(180))}

    _check(desk)
    _check(desk)

    trade = desk.last_trade()
    assert _warnings(desk) == []
    assert (trade["stop_price"], trade["target_price"]) == (135.0, 180.0)
    assert [e["event"] for e in json.loads(trade["events_json"])].count("exits_found_at_broker") == 1


def test_a_stop_placed_by_hand_on_some_shares_leaves_the_others_reported(desk):
    _bought_without_stop(desk)
    desk.broker.hand_placed = {"AAPL": LiveExits(Decimal(4), Decimal(135))}
    _check(desk)
    assert "6 shares of AAPL" in _warnings(desk)[0]
    assert desk.last_trade()["stop_price"] == 140.0


def test_the_stop_of_the_bracket_is_not_counted_twice(desk):
    desk.buy()
    desk.broker.hand_placed = {"AAPL": LiveExits(Decimal(10), Decimal(135))}  # the list holds the bracket's stop too
    _check(desk)
    assert desk.last_trade()["stop_price"] == 140.0


def test_unreadable_orders_are_not_a_missing_stop(desk, monkeypatch):
    _bought_without_stop(desk)

    def unreadable():
        raise ConnectionError("network down")

    monkeypatch.setattr(desk.broker, "live_exits", unreadable)
    _check(desk)
    assert _warnings(desk) == [] and desk.flow.live_exits == {}


def test_a_trade_with_only_the_last_piece_of_its_buy_is_corrected_once(desk):
    bought = desk.buy()
    order = desk.broker.orders[bought.broker_order_id]
    order.filled_quantity, order.average_fill_price = Decimal(78), Decimal("149.5")
    desk.flow._quantities_checked.clear()  # as after a restart

    _check(desk)
    _check(desk)

    trade = desk.last_trade()
    assert (trade["qty"], trade["entry_price"]) == (78.0, 149.5)
    assert len([i for i in desk.db.list_inbox() if i["kind"] == "trade_quantity_corrected"]) == 1


def test_a_trade_partly_sold_is_not_touched(desk):
    bought = desk.buy()
    desk.db.connection.execute("UPDATE trades SET closed_qty = 3")
    desk.broker.orders[bought.broker_order_id].filled_quantity = Decimal(78)
    desk.flow._quantities_checked.clear()
    _check(desk)
    assert desk.last_trade()["qty"] == 10.0


def _order(oid, kind, status, price, qty="156", legs=None, side="sell"):
    return SimpleNamespace(
        id=oid, symbol="AAPL", side=side, status=SimpleNamespace(value=status), qty=qty, filled_qty="0", legs=legs,
        stop_price=price if kind == "stop" else None, limit_price=price if kind == "limit" else None,
    )


def test_alpaca_exits_count_each_leg_once_and_only_while_it_works():
    stop = _order("s", "stop", "held", "320")
    orders = [
        _order("t", "limit", "new", "390", legs=[stop]),
        stop,
        _order("old", "stop", "canceled", "100"),
        _order("b", "limit", "new", "300", side="buy"),
    ]
    adapter = AlpacaBracketAdapter(SimpleNamespace(get_orders=lambda request: orders))
    assert adapter.live_exits() == {"AAPL": LiveExits(Decimal(156), Decimal(320), Decimal(390))}


@pytest.mark.parametrize(("protected", "stop"), [(156, 320.0), (100, None)])
def test_a_position_without_a_trade_shows_the_live_stop_only_when_it_covers_every_share(tmp_path, protected, stop):
    db = OfficeDB(tmp_path / "x.db")
    exits = {"AAPL": LiveExits(Decimal(protected), Decimal(320), Decimal(390))}
    position = _with_live_exits({"symbol": "AAPL", "qty": 156.0, "current_price": 342.0}, exits)
    db.insert_portfolio_snapshot(equity=100000, cash=1000, positions=json.dumps([position]), ts="2026-12-23T20:00:00Z")
    shown = open_positions(db.connection, datetime(2026, 12, 23, 21, tzinfo=UTC))[0]
    assert (shown["stop_price"], shown["target_price"]) == (stop, 390.0)
