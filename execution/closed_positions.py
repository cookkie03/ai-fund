"""Closing the trades whose position is gone at the broker, with the price of the sale that closed them."""

from __future__ import annotations

import logging
from datetime import datetime
from decimal import Decimal
from typing import Any

from execution.order_types import Sale
from execution.trade_exits import ExitReason
from storage.office_db import utc_now_iso

logger = logging.getLogger(__name__)


def closing_sale(sales: list[Sale], shares: Decimal, opened: datetime, closed: datetime | None = None) -> Sale | None:
    """The sales that closed ``shares``, as one sale at their average price; None when they do not cover all of them.

    Only sales between ``opened`` and ``closed`` count, from the newest back: 6 at 10 and 4 at 20 give 10 at 14.
    """
    left, value, used = shares, Decimal(0), []
    for sale in sorted(sales, key=lambda s: s.filled_at, reverse=True):
        if left <= 0 or sale.filled_at < opened:
            break
        if closed is not None and sale.filled_at > closed:
            continue
        part = min(left, sale.quantity)
        value += part * sale.price
        left -= part
        used.append(sale)
    if shares <= 0 or left > 0:
        return None
    kinds = {sale.kind for sale in used}
    return Sale(shares, value / shares, used[0].filled_at, kinds.pop() if len(kinds) == 1 else "other")


def _time(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


class ClosedPositionsMixin:
    """Closing the open trades whose position no longer exists at the broker."""

    def _close_trades_without_position(self, held: set[str]) -> None:
        """Close the open trades whose position no longer exists at the broker."""
        rows = self.db.connection.execute("SELECT * FROM trades WHERE closed_ts IS NULL").fetchall()
        gone = [trade for trade in rows if trade["ticker"].upper() not in held]
        shares: dict[str, Decimal] = {}
        for trade in gone:
            ticker = trade["ticker"].upper()
            shares[ticker] = shares.get(ticker, Decimal(0)) + _shares_left(trade)
        for trade in gone:
            ticker = trade["ticker"].upper()
            try:
                price, reason, ts = self._exit_of(trade, shares[ticker])
            except Exception as exc:
                # A trade closed without its price stays without a result: better to try again at the next sync.
                logger.warning("Sale that closed %s unreadable at the broker: %s", ticker, exc)
                continue
            self.trade_manager.record_exit_fill(
                trade_id=int(trade["id"]), exit_price=price, exit_reason=reason, ts=ts or utc_now_iso(), ticker=ticker
            )

    def _exit_of(self, trade: Any, shares: Decimal) -> tuple[float | None, ExitReason, str | None]:
        """Price, reason and time of the sale that closed a trade; ``shares`` are those of all the trades closed with it."""
        entry_order = self.db.get_order(trade["entry_order_id"])
        parent_id = entry_order["broker_order_id"] if entry_order else None
        parent = self.broker.get_order(parent_id) if parent_id else None
        for leg in getattr(parent, "legs", None) or ():
            status = getattr(leg, "status", None)
            if getattr(status, "value", status) not in ("fill", "filled"):
                continue
            price = getattr(leg, "filled_avg_price", None) or getattr(leg, "average_fill_price", None)
            order_type = getattr(leg, "order_type", None) or getattr(leg, "type", None)
            order_type = getattr(order_type, "value", order_type)
            if price is None or order_type not in ("limit", "stop", "stop_limit"):
                continue
            filled_at = getattr(leg, "filled_at", None)
            return float(price), "tp" if order_type == "limit" else "sl", str(filled_at) if filled_at else None
        sale = closing_sale(self.broker.finished_sells(trade["ticker"]), shares, _time(trade["opened_ts"]))
        if sale is None:
            return None, "reconciled_unknown", None
        reasons: dict[str, ExitReason] = {"stop": "sl", "target": "tp"}
        return float(sale.price), reasons.get(sale.kind, "reconciled_unknown"), sale.filled_at.isoformat()

    def _price_trades_closed_without_a_price(self) -> None:
        """Old versions closed a trade sold by hand without its price: look once for the sale at the broker."""
        rows = self.db.connection.execute(
            "SELECT * FROM trades WHERE closed_ts IS NOT NULL AND exit_price IS NULL AND realized_pnl IS NULL "
            "AND exit_reason = 'reconciled_unknown'"
        ).fetchall()
        for trade in rows:
            if trade["id"] in self._exits_checked:
                continue
            together = [t for t in rows if t["ticker"] == trade["ticker"] and t["closed_ts"] == trade["closed_ts"]]
            shares = sum((Decimal(str(t["qty"])) for t in together), Decimal(0))
            try:
                sales = self.broker.finished_sells(trade["ticker"])
            except Exception as exc:
                logger.warning("Sales of %s unreadable at the broker: %s", trade["ticker"], exc)
                continue  # tried again at the next check
            self._exits_checked.add(trade["id"])
            sale = closing_sale(sales, shares, _time(trade["opened_ts"]), _time(trade["closed_ts"]))
            if sale is None:
                continue
            price = float(sale.price)
            profit = (price - float(trade["entry_price"])) * float(trade["qty"])
            with self.db.transaction():
                self.db.set_exit_price(trade["id"], price, profit)
                self.db.add_inbox("trade_exit_price_found", f"Trade {trade['id']} on {trade['ticker']}: sold at {price:.2f}.")


def _shares_left(trade: Any) -> Decimal:
    return Decimal(str(trade["qty"])) - Decimal(str(trade["closed_qty"] or 0))
