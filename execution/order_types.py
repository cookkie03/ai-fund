"""Types shared by the order flow: the bracket-broker port, the outcome of an order action and draft (de)serialization."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Protocol, runtime_checkable

from execution.order_draft import OrderDraft
from execution.risk_gate import GateOrder


@dataclass(frozen=True)
class Sale:
    """Shares sold at the broker: ``kind`` is "stop", "target" (the limit of a protected position) or "other"."""

    quantity: Decimal
    price: Decimal
    filled_at: datetime
    kind: str = "other"


@dataclass(frozen=True)
class LiveExits:
    """Stops and targets working at the broker for one ticker, whoever placed them."""

    stop_quantity: Decimal = Decimal(0)
    stop: Decimal | None = None  # the lowest one: the risk is never shown smaller than it is
    target: Decimal | None = None


@runtime_checkable
class BracketBroker(Protocol):
    """Protocol for bracket order execution with the broker."""

    def submit_bracket(
        self,
        client_order_id: str,
        symbol: str,
        side: str,
        qty: Decimal,
        limit_price: Decimal,
        take_profit: Decimal,
        stop_loss: Decimal,
    ) -> str:
        """Submit a bracket order and return the broker order ID."""
        ...

    def modify_stop(self, broker_order_id: str, stop: Decimal) -> None:
        """Modify stop loss price on an active bracket order."""
        ...

    def modify_take_profit(self, broker_order_id: str, take_profit: Decimal) -> str:
        """Modify take profit price on an active bracket order; return the id of the take-profit order."""
        ...

    def cancel(self, broker_order_id: str) -> None:
        """Cancel an open order by broker order ID."""
        ...

    def live_stop_quantity(self, broker_order_id: str) -> Decimal:
        """Shares protected by the live stop of a bracket or OCO order; an unreadable broker raises."""
        ...

    def live_exits(self) -> dict[str, LiveExits]:
        """Working stops and targets of the whole account, by ticker; an unreadable broker raises."""
        ...

    def finished_sells(self, symbol: str) -> list[Sale]:
        """Sells of a ticker already executed, whoever placed them; an unreadable broker raises."""
        ...

    def find_by_client_id(self, client_order_id: str) -> Any | None:
        """Find an order by client order ID (reconciliation / idempotency)."""
        ...

    def get_order(self, broker_order_id: str) -> Any | None:
        """Get order status/details by broker order ID."""
        ...

    def get_open_orders(self, symbol: str | None = None) -> list[Any]:
        """Get open orders, optionally filtered by symbol."""
        ...

    def is_market_open(self) -> bool:
        """Check if market is currently open for trading."""
        ...


def is_explicit_rejection(exc: Exception) -> bool:
    """Only classify structured, definitive client errors as rejection."""
    status = getattr(exc, "status_code", None)
    if status is None:
        status = getattr(getattr(exc, "response", None), "status_code", None)
    return isinstance(status, int) and 400 <= status < 500 and status not in (408, 409, 425, 429)


@dataclass(frozen=True)
class Outcome:
    """Outcome of order processing, approval, or cancellation."""

    status: str  # "submitted", "pending", "queued", "superseded", "deferred", "rejected", "expired"
    reasons: tuple[str, ...] = ()
    order_id: int | None = None
    client_order_id: str | None = None
    broker_order_id: str | None = None
    action: str = ""

    @property
    def is_deferred(self) -> bool:
        return self.status == "deferred"

    @property
    def is_submitted(self) -> bool:
        return self.status == "submitted"

    @property
    def is_pending(self) -> bool:
        return self.status == "pending"

    @property
    def is_queued(self) -> bool:
        return self.status == "queued"


def draft_to_dict(draft: OrderDraft) -> dict[str, Any]:
    return {
        "symbol": draft.symbol,
        "side": draft.side,
        "entry": str(draft.entry),
        "stop": str(draft.stop) if draft.stop is not None else None,
        "take_profit": str(draft.take_profit) if draft.take_profit is not None else None,
        "quantity": str(draft.quantity),
        "risk_reward": str(draft.risk_reward) if draft.risk_reward is not None else None,
        "risk_amount": str(draft.risk_amount) if draft.risk_amount is not None else None,
        "notional": str(draft.notional),
        "atr": str(draft.atr) if draft.atr is not None else None,
    }


def draft_from_dict(d: dict[str, Any]) -> OrderDraft:
    return OrderDraft(
        symbol=d["symbol"],
        side=d["side"],
        entry=Decimal(str(d["entry"])),
        stop=Decimal(str(d["stop"])) if d.get("stop") is not None else None,
        take_profit=Decimal(str(d["take_profit"])) if d.get("take_profit") is not None else None,
        quantity=Decimal(str(d["quantity"])),
        risk_reward=Decimal(str(d["risk_reward"])) if d.get("risk_reward") is not None else None,
        risk_amount=Decimal(str(d["risk_amount"])) if d.get("risk_amount") is not None else None,
        notional=Decimal(str(d["notional"])),
        atr=Decimal(str(d["atr"])) if d.get("atr") is not None else None,
    )


def gate_order_for(draft: OrderDraft, sector: str) -> GateOrder:
    """The Risk Gate view of a draft.

    A buy needs a real stop and take profit: without them it raises ValueError, never a
    placeholder. A sell closes an open position, so stop and target (which GateOrder
    requires positive) are set to the entry price.
    """
    if draft.side == "buy":
        if draft.stop is None or draft.take_profit is None:
            raise ValueError(f"A buy of {draft.symbol} needs a stop and a take profit")
        return GateOrder(
            symbol=draft.symbol,
            side="buy",
            quantity=draft.quantity,
            entry=draft.entry,
            stop=draft.stop,
            take_profit=draft.take_profit,
            sector=sector,
        )
    return GateOrder(
        symbol=draft.symbol,
        side="sell",
        quantity=draft.quantity,
        entry=draft.entry,
        stop=draft.entry,
        take_profit=draft.entry,
        sector=sector,
    )
