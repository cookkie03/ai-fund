"""SafeBrokerReader passes the broker's entry and current price through to the portfolio snapshot."""

from decimal import Decimal

from brokers.models import Position
from execution.broker_adapters import SafeBrokerReader
from runtime.portfolio import _snapshot_position


class _Broker:
    def get_positions(self):
        return [
            Position(
                symbol="aapl", asset_class="us_equity", side="long", quantity=Decimal("156"),
                quantity_available=Decimal("156"), average_entry_price=Decimal("330.00"),
                current_price=Decimal("347.07"), market_value=Decimal("54142.92"),
                unrealized_profit_loss=Decimal("2650.92"),
            )
        ]


def test_positions_keep_entry_and_current_price() -> None:
    (pos,) = SafeBrokerReader(_Broker()).get_positions()
    assert pos["symbol"] == "AAPL" and pos["qty"] == 156.0
    assert pos["avg_entry_price"] == 330.0 and pos["current_price"] == 347.07
    assert pos["cost_basis"] == 330.0 * 156
    assert pos["unrealized_pl"] == 2650.92
    snap = _snapshot_position(pos)
    assert snap["entry"] == 330.0 and snap["current_price"] == 347.07
