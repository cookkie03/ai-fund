"""A position sold at the broker by hand keeps the price of its sale (#165)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest

from analysis.trade_results import trade_pnl
from execution.broker_adapters import AlpacaBracketAdapter
from execution.closed_positions import closing_sale
from execution.order_types import Sale
from storage.office_db import OfficeDB
from tests.execution.test_repeated_sells import Desk

T0 = datetime(2026, 12, 1, 15, tzinfo=UTC)


def _sale(shares, price, hours, kind="other") -> Sale:
    return Sale(Decimal(shares), Decimal(price), T0 + timedelta(hours=hours), kind)


@pytest.fixture
def desk(tmp_path) -> Desk:
    return Desk(OfficeDB(tmp_path / "closed.db"))


def _position_gone(desk) -> None:
    desk.flow.broker_reader = SimpleNamespace(get_positions=lambda: [])
    desk.flow._stops_checked_at = None
    desk.flow.sync_broker_orders()


def _sold_now(shares, price, kind="other") -> Sale:
    return Sale(Decimal(shares), Decimal(price), datetime.now(UTC) + timedelta(seconds=1), kind)


@pytest.mark.parametrize(
    ("sales", "price"),
    [
        ([_sale(10, 12, 1)], 12),
        ([_sale(4, 20, 1), _sale(6, 10, 2)], 14),
        ([_sale(50, 99, -1), _sale(10, 12, 1)], 12),  # sold before this trade
        ([_sale(9, 12, 1)], None),  # one share is missing
        ([_sale(10, 12, 9)], None),  # sold after the trade was closed
        ([], None),
    ],
)
def test_the_sales_must_cover_every_share(sales, price):
    sale = closing_sale(sales, Decimal(10), T0, T0 + timedelta(hours=5))
    assert (sale and sale.price) == price


@pytest.mark.parametrize(("kind", "reason"), [("other", "reconciled_unknown"), ("stop", "sl"), ("target", "tp")])
def test_a_position_sold_by_hand_keeps_price_and_result(desk, kind, reason):
    desk.buy()
    entry = desk.last_trade()["entry_price"]
    desk.broker.hand_sold = {"AAPL": [_sold_now(10, 160, kind)]}
    _position_gone(desk)
    trade = desk.last_trade()
    assert (trade["exit_price"], trade["exit_reason"]) == (160.0, reason)
    assert trade_pnl(trade) == pytest.approx((160 - entry) * 10)


def test_unreadable_sales_leave_the_trade_open_until_they_can_be_read(desk, monkeypatch):
    desk.buy()

    def unreadable(symbol):
        raise ConnectionError("network down")

    with monkeypatch.context() as patch:
        patch.setattr(desk.broker, "finished_sells", unreadable)
        _position_gone(desk)
        assert desk.last_trade()["closed_ts"] is None
    desk.broker.hand_sold = {"AAPL": [_sold_now(10, 160)]}
    _position_gone(desk)
    assert desk.last_trade()["exit_price"] == 160.0


def test_a_trade_already_closed_without_its_price_gets_it_once(desk):
    desk.buy()
    _position_gone(desk)
    assert desk.last_trade()["exit_price"] is None
    closed = datetime.now(UTC) + timedelta(minutes=5)
    desk.db.connection.execute("UPDATE trades SET closed_ts = ?", (closed.isoformat(),))
    desk.broker.hand_sold = {"AAPL": [_sold_now(10, 160)]}
    desk.flow._exits_checked.clear()  # as after a restart

    _position_gone(desk)
    _position_gone(desk)

    assert desk.last_trade()["exit_price"] == 160.0
    assert len([i for i in desk.db.list_inbox() if i["kind"] == "trade_exit_price_found"]) == 1


def test_alpaca_sales_keep_only_executed_sells():
    def order(side="sell", filled="10", stop=None, order_class="simple"):
        return SimpleNamespace(
            side=side, filled_qty=filled, filled_avg_price="12.5", filled_at=T0, stop_price=stop, order_class=order_class
        )

    orders = [order(), order(stop="11"), order(order_class="oco"), order(filled="0"), order(side="buy")]
    adapter = AlpacaBracketAdapter(SimpleNamespace(get_orders=lambda request: orders))
    assert [s.kind for s in adapter.finished_sells("AAPL")] == ["other", "stop", "target"]
