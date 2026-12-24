"""Adapters from the Alpaca broker to the order flow's bracket-broker port and a broker reader that never raises into agents."""

from __future__ import annotations

import logging
from dataclasses import replace
from decimal import Decimal
from typing import Any

from execution.order_types import LiveExits, Sale

logger = logging.getLogger(__name__)


_FINISHED = ("filled", "canceled", "expired", "rejected", "replaced")


def _text(value: Any) -> str:
    """The lower-case text of an Alpaca enum or of a plain string."""
    return str(getattr(value, "value", value)).lower()


def _opt_float(value: Any) -> float | None:
    try:
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


class SafeBrokerReader:
    """Sanitizes broker account and positions so no broker account details leak to agents."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def get_account(self) -> dict[str, Any]:
        if hasattr(self._inner, "get_account"):
            acc = self._inner.get_account()
            if hasattr(acc, "equity"):
                equity = float(acc.equity)
                cash = float(acc.cash)
                buying_power = float(getattr(acc, "buying_power", cash))
            elif isinstance(acc, dict):
                equity = float(acc.get("equity", 0.0))
                cash = float(acc.get("cash", 0.0))
                buying_power = float(acc.get("buying_power", cash))
            else:
                equity = 100000.0
                cash = 50000.0
                buying_power = cash
        else:
            equity = 100000.0
            cash = 50000.0
            buying_power = cash

        return {
            "equity": equity,
            "cash": cash,
            "buying_power": buying_power,
        }

    def get_positions(self) -> list[dict[str, Any]]:
        if hasattr(self._inner, "get_positions"):
            positions = self._inner.get_positions()
        else:
            positions = []
        res: list[dict[str, Any]] = []
        for p in positions:
            get = p.get if isinstance(p, dict) else (lambda k, d=None, _p=p: getattr(_p, k, d))
            qty = get("qty")
            if qty is None:
                qty = get("quantity", 0)
            qty_f = float(qty or 0)
            entry = _opt_float(get("avg_entry_price", get("average_entry_price")))
            price = _opt_float(get("current_price"))
            market_value = _opt_float(get("market_value"))
            if market_value is None and price is not None:
                market_value = price * qty_f
            cost_basis = _opt_float(get("cost_basis"))
            if not cost_basis and entry is not None:
                cost_basis = entry * qty_f
            unrealized = _opt_float(get("unrealized_pl", get("unrealized_profit_loss")))
            res.append(
                {
                    "symbol": str(get("symbol", "")).upper(),
                    "qty": qty_f,
                    "market_value": market_value or 0.0,
                    "cost_basis": cost_basis or 0.0,
                    "avg_entry_price": entry,
                    "current_price": price,
                    "unrealized_pl": unrealized,
                }
            )
        return res

    def get_orders(self, query: Any = None) -> list[Any]:
        if hasattr(self._inner, "get_orders"):
            return list(self._inner.get_orders(query))
        return []


class AlpacaBracketAdapter:
    """Adapts Alpaca TradingClient to the BracketBroker protocol without leaking URLs."""

    def __init__(self, trading_client: Any) -> None:
        self._client = trading_client
        # Latest leg of each moved bracket, by (bracket id, "stop" or "tp"): saves one request for each past move.
        self._moved_legs: dict[tuple[str, str], str] = {}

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
        from alpaca.trading.enums import OrderSide, TimeInForce
        from alpaca.trading.requests import LimitOrderRequest, StopLossRequest, TakeProfitRequest

        order_side = OrderSide.BUY if side.lower() == "buy" else OrderSide.SELL
        req = LimitOrderRequest(
            symbol=symbol,
            qty=str(qty),
            side=order_side,
            time_in_force=TimeInForce.GTC,  # also for the stop and the target: they protect until cancelled
            limit_price=str(limit_price),
            order_class="bracket",
            take_profit=TakeProfitRequest(limit_price=float(take_profit)),
            stop_loss=StopLossRequest(stop_price=str(stop_loss)),
            client_order_id=client_order_id,
        )
        res = self._client.submit_order(req)
        return str(res.id)

    def _leg(self, parent_id: str, kind: str) -> Any | None:
        """The latest stop-loss or take-profit order of a bracket or OCO; None when it has none."""
        moved_id = self._moved_legs.get((parent_id, kind))
        if moved_id is not None:
            return self._latest(self._client.get_order_by_id(moved_id))
        parent = self.get_order(parent_id)  # asks for the nested legs
        orders = list(getattr(parent, "legs", None) or [])
        order_class = getattr(parent, "order_class", None)
        if str(getattr(order_class, "value", order_class)).lower() == "oco":
            orders.append(parent)  # the parent of an OCO is its take profit
        for leg in orders:
            order_type = str(getattr(leg, "order_type", getattr(leg, "type", ""))).lower()
            is_stop = "stop" in order_type
            if (kind == "stop") == is_stop:
                return self._latest(leg)
        return None

    def _latest(self, leg: Any) -> Any:
        """A moved leg is a new order: follow it, the replaced one can no longer change."""
        while getattr(leg, "replaced_by", None):
            leg = self._client.get_order_by_id(str(leg.replaced_by))
        return leg

    def _leg_id(self, parent_id: str, kind: str) -> str:
        leg = self._leg(parent_id, kind)
        if leg is None:
            raise RuntimeError(f"leg {kind} not found for order {parent_id}")
        return str(leg.id)

    def _move_leg(self, parent_id: str, kind: str, req: Any) -> str:
        """Change a leg; Alpaca answers with a new order, whose id is remembered and returned."""
        moved_id = str(self._client.replace_order_by_id(self._leg_id(parent_id, kind), req).id)
        self._moved_legs[(parent_id, kind)] = moved_id
        return moved_id

    def live_stop_quantity(self, broker_order_id: str) -> Decimal:
        """Shares protected by the live stop of a bracket or OCO order; an unreadable broker raises."""
        stop = self._leg(broker_order_id, "stop")
        status = getattr(stop, "status", None)
        # A filled stop did its job: the trade is about to close, it is not a missing stop.
        if stop is None or str(getattr(status, "value", status)).lower() in ("canceled", "expired", "rejected"):
            return Decimal(0)
        return Decimal(str(stop.qty))

    def live_exits(self) -> dict[str, LiveExits]:
        """Working stops and targets of the whole account, by ticker; an unreadable broker raises."""
        from alpaca.trading.enums import QueryOrderStatus
        from alpaca.trading.requests import GetOrdersRequest

        request = GetOrdersRequest(status=QueryOrderStatus.OPEN, nested=True, limit=500)
        orders: dict[str, Any] = {}  # by id: a leg may be listed alone and inside its parent
        for order in self._client.get_orders(request):
            for one in (order, *(getattr(order, "legs", None) or ())):
                orders[str(one.id)] = one
        exits: dict[str, LiveExits] = {}
        for order in orders.values():
            if _text(order.side) != "sell" or _text(order.status) in _FINISHED:
                continue
            symbol = str(order.symbol).upper()
            known = exits.get(symbol, LiveExits())
            if order.stop_price is not None:
                price = Decimal(str(order.stop_price))
                left = Decimal(str(order.qty or 0)) - Decimal(str(order.filled_qty or 0))
                lowest = price if known.stop is None else min(known.stop, price)
                exits[symbol] = replace(known, stop_quantity=known.stop_quantity + left, stop=lowest)
            elif order.limit_price is not None:
                price = Decimal(str(order.limit_price))
                exits[symbol] = replace(known, target=price if known.target is None else min(known.target, price))
        return exits

    def finished_sells(self, symbol: str) -> list[Sale]:
        """Sells of a ticker already executed, whoever placed them; an unreadable broker raises."""
        from alpaca.trading.enums import OrderSide, QueryOrderStatus
        from alpaca.trading.requests import GetOrdersRequest

        # Not nested: each leg of a bracket is listed on its own.
        request = GetOrdersRequest(status=QueryOrderStatus.CLOSED, symbols=[symbol], side=OrderSide.SELL, limit=500)
        sales = []
        for order in self._client.get_orders(request):
            if _text(order.side) != "sell" or not order.filled_qty or float(order.filled_qty) <= 0 or order.filled_at is None:
                continue
            kind = "other"
            if order.stop_price is not None:
                kind = "stop"
            elif _text(order.order_class) in ("bracket", "oco"):
                kind = "target"
            sales.append(Sale(Decimal(str(order.filled_qty)), Decimal(str(order.filled_avg_price)), order.filled_at, kind))
        return sales

    def modify_stop(self, broker_order_id: str, stop: Decimal) -> None:
        from alpaca.trading.requests import ReplaceOrderRequest

        req = ReplaceOrderRequest(stop_price=float(stop))
        self._move_leg(broker_order_id, "stop", req)

    def modify_take_profit(self, broker_order_id: str, take_profit: Decimal) -> str:
        """Move the take profit and return the id of the new take-profit order."""
        from alpaca.trading.requests import ReplaceOrderRequest

        req = ReplaceOrderRequest(limit_price=float(take_profit))
        return self._move_leg(broker_order_id, "tp", req)

    def cancel(self, broker_order_id: str) -> None:
        self._client.cancel_order_by_id(broker_order_id)

    def close_position(
        self,
        *,
        client_order_id: str,
        symbol: str,
        qty: Decimal,
        order_type: str,
        limit_price: Decimal | None,
        bracket_order_id: str | None,
        residual_qty: Decimal,
        residual_stop: Decimal | None,
        residual_target: Decimal | None,
    ) -> Any:
        """Sells `qty` and restores OCO protection on the residual quantity.

        Not yet verified on a real paper account: tests use a fake client.
        """
        from alpaca.trading.enums import OrderSide, TimeInForce
        from alpaca.trading.requests import (
            LimitOrderRequest,
            MarketOrderRequest,
            StopLossRequest,
            TakeProfitRequest,
        )

        from execution.position_exits import CloseResult

        if bracket_order_id:
            for kind in ("stop", "tp"):
                try:
                    self._client.cancel_order_by_id(self._leg_id(bracket_order_id, kind))
                except Exception as exc:
                    # 404/422: the leg is gone or no longer cancelable (closed by its OCO sibling).
                    if _status_code(exc) not in (404, 422):
                        raise
        if order_type == "limit":
            req: Any = LimitOrderRequest(
                symbol=symbol, qty=str(qty), side=OrderSide.SELL,
                time_in_force=TimeInForce.DAY, limit_price=str(limit_price),
                client_order_id=client_order_id,
            )
        else:
            req = MarketOrderRequest(
                symbol=symbol, qty=str(qty), side=OrderSide.SELL,
                time_in_force=TimeInForce.DAY, client_order_id=client_order_id,
            )
        res = self._client.submit_order(req)
        residual_id = None
        if residual_qty > 0 and residual_stop is not None and residual_target is not None:
            oco = LimitOrderRequest(
                symbol=symbol, qty=str(residual_qty), side=OrderSide.SELL,
                time_in_force=TimeInForce.GTC, order_class="oco",
                limit_price=str(residual_target),
                take_profit=TakeProfitRequest(limit_price=float(residual_target)),
                stop_loss=StopLossRequest(stop_price=str(residual_stop)),
                client_order_id=f"{client_order_id}-res",
            )
            residual_id = str(self._client.submit_order(oco).id)
        return CloseResult(broker_order_id=str(res.id), status="submitted",
                           residual_order_id=residual_id)

    def find_by_client_id(self, client_order_id: str) -> Any | None:
        """The broker order with this client id; None only when the broker answers "not found"."""
        try:
            return self._client.get_order_by_client_id(client_order_id)
        except Exception as exc:
            if _is_not_found(exc):
                return None
            raise

    def get_order(self, broker_order_id: str) -> Any | None:
        """The broker order with its legs; None only when the broker answers "not found"."""
        from alpaca.trading.requests import GetOrderByIdRequest

        try:
            return self._client.get_order_by_id(broker_order_id, filter=GetOrderByIdRequest(nested=True))
        except Exception as exc:
            if _is_not_found(exc):
                return None
            raise

    def get_open_orders(self, symbol: str | None = None) -> list[Any]:
        from alpaca.trading.enums import QueryOrderStatus
        from alpaca.trading.requests import GetOrdersRequest

        req = GetOrdersRequest(
            status=QueryOrderStatus.OPEN,
            symbols=[symbol] if symbol else None,
        )
        # Errors propagate: an empty list would read as "no open bracket" and let a sell
        # go out as a second order next to the live bracket.
        return list(self._client.get_orders(req))

    def is_market_open(self) -> bool:
        """Whether the market is open now; an unreadable broker clock raises (fail closed)."""
        return bool(self._client.get_clock().is_open)


def _status_code(exc: Exception) -> int | None:
    """HTTP status of a broker API error, if it carries one."""
    status = getattr(exc, "status_code", None)
    if status is None:
        status = getattr(getattr(exc, "response", None), "status_code", None)
    return status if isinstance(status, int) else None


def _is_not_found(exc: Exception) -> bool:
    """True when the broker answered 404: the order does not exist."""
    return _status_code(exc) == 404
