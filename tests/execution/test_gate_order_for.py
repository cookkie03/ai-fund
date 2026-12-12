"""gate_order_for: the Risk Gate view of a draft, shared by submission and approval."""

from decimal import Decimal

import pytest

from execution.order_draft import OrderDraft
from execution.order_types import gate_order_for


def _draft(side: str, stop: Decimal | None, take_profit: Decimal | None) -> OrderDraft:
    return OrderDraft(
        symbol="AAPL",
        side=side,
        entry=Decimal("100"),
        stop=stop,
        take_profit=take_profit,
        quantity=Decimal("5"),
        risk_reward=None,
        risk_amount=None,
        notional=Decimal("500"),
    )


def test_buy_keeps_stop_and_target_and_sector() -> None:
    gate = gate_order_for(_draft("buy", Decimal("95"), Decimal("110")), "Technology")
    assert (gate.side, gate.stop, gate.take_profit, gate.sector) == ("buy", Decimal("95"), Decimal("110"), "Technology")
    assert (gate.quantity, gate.entry) == (Decimal("5"), Decimal("100"))


def test_buy_without_levels_is_refused_not_given_placeholders() -> None:
    with pytest.raises(ValueError, match="stop and a take profit"):
        gate_order_for(_draft("buy", None, Decimal("110")), "")
    with pytest.raises(ValueError, match="stop and a take profit"):
        gate_order_for(_draft("buy", Decimal("95"), None), "")


def test_sell_sets_levels_to_entry() -> None:
    gate = gate_order_for(_draft("sell", None, None), "Energy")
    assert (gate.side, gate.stop, gate.take_profit, gate.sector) == ("sell", Decimal("100"), Decimal("100"), "Energy")
