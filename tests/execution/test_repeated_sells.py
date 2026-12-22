"""The Portfolio Manager can sell again: on the same position, and on the next one (#138)."""

from __future__ import annotations

import json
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

BUY = OrderDraft(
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
CTX = RiskGateContext(
    equity=Decimal("100000"),
    cash=Decimal("50000"),
    positions={"AAPL": Decimal("1500")},
    position_quantities={"AAPL": Decimal("10")},
    sector_map={"AAPL": "Tech"},
)


class Desk:
    """One office on a fake broker, driven only through the order flow."""

    def __init__(self, db: OfficeDB) -> None:
        self.db = db
        self.broker = FakeBracketBroker()
        self.flow = build_test_office(db=db, broker=self.broker).order_flow
        self.flow.trade_manager = TradeManager(db=db, broker=self.broker)
        self.flow.broker_reader = SimpleNamespace(
            get_positions=lambda: [SimpleNamespace(symbol="AAPL", quantity=10)]
        )

    def buy(self, entry: str = "150"):
        bought = self.flow.process_accepted_order("AAPL", "BUY", replace(BUY, entry=Decimal(entry)), CTX)
        self.broker.fill_order(bought.broker_order_id)
        self.flow.sync_broker_orders()
        assert self.flow.trade_manager.get_open_trade("AAPL") is not None
        return bought

    def sell(self, price: str):
        draft = replace(
            BUY, side="sell", entry=Decimal(price), stop=None, take_profit=None, risk_reward=None, risk_amount=None
        )
        return self.flow.process_accepted_order("AAPL", "SELL", draft, CTX)

    def stream_fill(self, order_id: str, price: float, order_type: str) -> None:
        self.flow.apply_broker_update(
            {
                "event": "fill",
                "price": price,
                "qty": 10.0,
                "timestamp": "2026-06-02T10:00:00Z",
                "order": {"id": order_id, "client_order_id": f"broker-{order_id}", "symbol": "AAPL",
                          "side": "sell", "type": order_type},
            }
        )

    def stream_buy_fill(self, bought) -> None:
        self.broker.fill_order(bought.broker_order_id)
        self.flow.apply_broker_update(
            {"event": "fill", "price": 150.0, "qty": 10.0, "timestamp": "2026-06-02T11:00:00Z",
             "order": {"id": bought.broker_order_id, "symbol": "AAPL", "side": "buy", "type": "limit"}}
        )

    def status(self, outcome) -> str:
        return self.db.get_order(outcome.order_id)["status"]

    def last_trade(self) -> dict:
        return dict(self.db.connection.execute("SELECT * FROM trades ORDER BY id DESC LIMIT 1").fetchone())


@pytest.fixture
def desk(tmp_path) -> Desk:
    return Desk(OfficeDB(tmp_path / "sells.db"))


def test_a_sell_carries_the_id_of_the_take_profit_order_not_of_the_entry(desk):
    bought = desk.buy()

    sold = desk.sell("160")

    assert sold.broker_order_id != bought.broker_order_id
    assert sold.broker_order_id == desk.broker.take_profit_legs[bought.broker_order_id]
    assert desk.db.get_order(sold.order_id)["broker_order_id"] == sold.broker_order_id


def test_second_sell_moves_the_target_again_and_supersedes_the_first(desk):
    bought = desk.buy()
    first = desk.sell("160")
    desk.flow.sync_broker_orders()

    second = desk.sell("155")

    assert second.status == "submitted", second.reasons
    assert desk.broker.orders[bought.broker_order_id].take_profit == Decimal("155")
    assert desk.broker.cancelled_orders == []  # cancelling a bracket order would remove the stop too
    assert desk.status(first) == "superseded"
    desk.flow.sync_broker_orders()
    assert desk.status(second) == "submitted"


def test_the_sell_that_fills_closes_the_trade_as_a_portfolio_manager_sell(desk):
    desk.buy()
    sold = desk.sell("160")
    desk.broker.fill_order(sold.broker_order_id, 160)

    desk.flow.sync_broker_orders()

    assert desk.status(sold) == "filled"
    trade = desk.last_trade()
    assert (trade["exit_reason"], trade["exit_price"]) == ("pm_sell", 160.0)


def test_a_sell_filled_in_pieces_closes_the_whole_trade_at_the_average_price(desk):
    """Alpaca's last fill event carries the size and price of the last piece, the order carries the totals."""
    desk.buy()
    sold = desk.sell("160")

    desk.flow.apply_broker_update(
        {"event": "fill", "price": 161.0, "qty": 6.0, "timestamp": "2026-06-02T10:00:00Z",
         "order": {"id": sold.broker_order_id, "symbol": "AAPL", "side": "sell", "type": "limit",
                   "filled_qty": "10", "filled_avg_price": "160.4"}}
    )

    trade = desk.last_trade()
    assert trade["closed_ts"] is not None
    assert trade["exit_price"] == 160.4


def test_sell_works_on_the_next_position_bought_before_a_sync(desk):
    desk.buy()
    first = desk.sell("160")
    # The stop closes the position and a new buy fills before any sync runs.
    desk.stream_fill("stop-leg", 140.0, "stop")
    desk.broker.orders[first.broker_order_id].status = "cancelled"

    desk.buy("148")
    second = desk.sell("158")

    assert second.status == "submitted", second.reasons
    desk.flow.sync_broker_orders()
    assert desk.status(first) == "cancelled"
    assert desk.status(second) == "submitted"
    assert desk.flow.trade_manager.get_open_trade("AAPL") is not None


def _make_old_row(desk, bought, sold) -> None:
    """Rewrite a sell as the version before #138 stored it: with the id of the entry bracket."""
    desk.db.update_order_status(sold.order_id, status="submitted", broker_order_id=bought.broker_order_id)


def test_an_old_sell_row_does_not_block_the_next_sell(desk):
    bought = desk.buy()
    old = desk.sell("160")
    _make_old_row(desk, bought, old)
    desk.flow.sync_broker_orders()
    assert desk.status(old) == "submitted"  # the filled entry is not a filled sell

    second = desk.sell("155")

    assert second.status == "submitted", second.reasons
    assert desk.status(old) == "superseded"


def test_an_old_sell_row_ends_with_its_own_trade_not_with_the_newest_one(desk):
    bought = desk.buy()
    old = desk.sell("160")
    _make_old_row(desk, bought, old)
    desk.stream_fill("stop-leg", 140.0, "stop")

    desk.buy("148")  # a new trade is open when the sync runs

    assert desk.status(old) == "cancelled"


def test_a_target_moved_by_hand_supersedes_the_sell(desk):
    desk.buy()
    sold = desk.sell("160")

    desk.flow.trade_manager.set_exit_levels("AAPL", target=Decimal("175"))
    desk.flow.sync_broker_orders()

    assert desk.status(sold) == "superseded"


def test_a_target_the_broker_refuses_to_move_defers_the_sell_and_keeps_the_first(desk, monkeypatch):
    desk.buy()
    first = desk.sell("160")

    def refuse(broker_order_id, take_profit):
        raise ConnectionError("network down")

    monkeypatch.setattr(desk.broker, "modify_take_profit", refuse)
    second = desk.sell("155")

    assert second.status == "deferred"
    assert "network down" in second.reasons[0]
    assert desk.status(second) == "deferred"
    assert desk.status(first) == "submitted"


def _insert_manual_close(desk, broker_order_id: str | None) -> int:
    return desk.db.insert_order(
        ticker="AAPL", side="sell", draft={"symbol": "AAPL", "side": "sell", "kind": "manual_close"},
        draft_hash="manual", approval_status="approved", client_order_id="close-aapl-1",
        broker_order_id=broker_order_id, status="submitted" if broker_order_id else "submitting",
    )


def test_a_manual_close_in_progress_is_never_cancelled_or_replaced(desk):
    desk.buy()
    close_id = _insert_manual_close(desk, "manual-1")

    sold = desk.sell("155")

    assert sold.status == "deferred"
    assert "manual close" in sold.reasons[0].lower()
    assert desk.broker.cancelled_orders == []
    assert desk.broker.modified_take_profits == []
    assert desk.db.get_order(close_id)["status"] == "submitted"


def test_a_manual_close_that_never_reached_the_broker_does_not_block_sells(desk):
    desk.buy()
    _insert_manual_close(desk, None)

    assert desk.sell("155").status == "submitted"


def test_a_manual_close_that_cannot_be_read_defers_the_sell(desk, monkeypatch):
    desk.buy()
    _insert_manual_close(desk, None)
    original = desk.broker.find_by_client_id

    def find(client_order_id):
        if client_order_id.startswith("close-"):
            raise ConnectionError("network down")
        return original(client_order_id)

    monkeypatch.setattr(desk.broker, "find_by_client_id", find)

    assert desk.sell("155").status == "deferred"
    assert desk.broker.modified_take_profits == []


def test_halt_leaves_the_exit_orders_of_a_position_at_the_broker(desk):
    """Cancelling the take profit would cancel the stop with it, and leave the position unprotected."""
    desk.buy()
    sold = desk.sell("160")

    desk.flow.halt.halt(cancel_open=True)

    assert desk.broker.cancelled_orders == []
    assert desk.status(sold) == "submitted"


def test_an_approved_sell_replaces_the_earlier_one_only_when_it_is_sent(desk):
    desk.buy()
    first = desk.sell("160")
    desk.flow.approval_mode = "manual"

    waiting = desk.sell("155")
    assert (waiting.status, desk.status(first)) == ("pending", "submitted")
    desk.flow.approve(waiting.order_id)

    assert (desk.status(waiting), desk.status(first)) == ("submitted", "superseded")
    assert "superseded" not in [event["event"] for event in desk.db.list_order_events(waiting.order_id)]


def test_the_same_sell_twice_changes_the_broker_once(desk):
    desk.buy()
    first = desk.sell("160")

    again = desk.sell("160")

    assert (again.status, again.order_id) == ("submitted", first.order_id)
    assert len(desk.broker.modified_take_profits) == 1


def test_the_same_sell_on_a_new_position_moves_the_new_bracket(desk):
    desk.buy()
    first = desk.sell("160")
    desk.stream_fill("stop-leg", 140.0, "stop")
    desk.broker.orders[first.broker_order_id].status = "cancelled"
    # No sync runs: the old sell is still "submitted" when the same draft comes back.
    bought = desk.flow.process_accepted_order("AAPL", "BUY", BUY, CTX)
    desk.stream_buy_fill(bought)

    second = desk.sell("160")

    assert second.order_id != first.order_id
    assert desk.broker.modified_take_profits[-1] == (bought.broker_order_id, Decimal("160"))
    assert (desk.status(first), desk.status(second)) == ("superseded", "submitted")


def test_the_same_sell_after_a_target_moved_by_hand_moves_it_again(desk):
    bought = desk.buy()
    first = desk.sell("160")
    desk.flow.trade_manager.set_exit_levels("AAPL", target=Decimal("175"))

    second = desk.sell("160")

    assert second.order_id != first.order_id
    assert desk.broker.orders[bought.broker_order_id].take_profit == Decimal("160")


def test_the_same_sell_is_deferred_when_the_earlier_one_cannot_be_read(desk, monkeypatch):
    desk.buy()
    first = desk.sell("160")

    def unreadable(broker_order_id):
        raise ConnectionError("network down")

    monkeypatch.setattr(desk.broker, "get_order", unreadable)
    second = desk.sell("160")

    assert second.status == "deferred"
    assert "network down" in second.reasons[0]
    assert len(desk.broker.modified_take_profits) == 1
    assert desk.status(first) == "submitted"


def test_a_sell_updates_the_target_of_the_trade_and_remembers_the_original(desk):
    """The cockpit shows the trade's target, and a partial close restores it at the broker."""
    desk.buy()
    assert desk.last_trade()["target_price"] == 170.0

    first = desk.sell("160")
    assert desk.last_trade()["target_price"] == 160.0
    second = desk.sell("155")
    assert desk.last_trade()["target_price"] == 155.0

    for sold in (first, second):
        moved = [e for e in desk.db.list_order_events(sold.order_id) if e["event"] == "tp_modified_for_sell"]
        assert json.loads(moved[0]["detail_json"])["original_target"] == 170.0


def test_a_target_moved_by_hand_becomes_the_original_of_the_next_sell(desk):
    desk.buy()
    desk.sell("160")
    desk.flow.trade_manager.set_exit_levels("AAPL", target=Decimal("175"))

    sold = desk.sell("155")

    moved = [e for e in desk.db.list_order_events(sold.order_id) if e["event"] == "tp_modified_for_sell"]
    assert json.loads(moved[0]["detail_json"])["original_target"] == 175.0
