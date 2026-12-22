"""Orders that end before they are filled: the cancels of a halt and the part that was filled."""

from __future__ import annotations

import logging
from decimal import Decimal
from typing import Any

logger = logging.getLogger(__name__)

_NOTHING_TO_CANCEL = ("fill", "filled", "canceled", "cancelled", "expired", "rejected", "replaced", "pending_cancel")


class OrderCancellationMixin:
    """Orders that end before they are filled: the cancels of a halt and the part that was filled."""

    def _cancel_orders_at_halt(self) -> None:
        """Cancel every working order at once, then look for positions left without a stop."""
        self._sync_order_statuses()
        missing = self._shares_without_stop()
        self._report_missing_stops(missing, self._held_tickers() or set())

    def _cancel_working_orders(self) -> None:
        """Ask the broker to cancel every working order; the broker sync then records what it confirms.

        Runs at the halt and at each broker sync while the system is halted, so an order that could
        not be cancelled, or that reached the broker late, is tried again.
        """
        rows = self.db.connection.execute(
            "SELECT * FROM orders WHERE status IN ('submitted', 'submitting', 'queued') ORDER BY id"
        ).fetchall()
        for row in rows:
            self._try_to_cancel(dict(row), "System halt", since=self.halt.halted_since())

    def _cancel_buys_past_their_check(self, now: str) -> None:
        """Cancel the unfilled buys whose ticker has reached its scheduled check: the PM decides again.

        Runs at each broker sync, so a cancel the broker has not confirmed is tried again.
        """
        rows = self.db.connection.execute(
            "SELECT o.*, MIN(t.when_ts) AS check_ts FROM orders o "
            "JOIN scheduled_tasks t ON UPPER(t.chat) = o.ticker "
            "WHERE o.side = 'buy' AND o.status IN ('submitted', 'submitting') "
            "AND t.source = 'agent' AND t.status != 'cancelled' "
            "AND julianday(t.when_ts) > julianday(o.created_ts) AND julianday(t.when_ts) <= julianday(?) "
            "GROUP BY o.id ORDER BY o.id",
            (now,),
        ).fetchall()
        for row in rows:
            self._try_to_cancel(dict(row), "Scheduled check reached", since=row["check_ts"])

    def cancel_unfilled_buys(self, now: str) -> None:
        """End the buys past their check before the Portfolio Manager looks at the ticker again."""
        self._cancel_buys_past_their_check(now)
        self._sync_order_statuses()

    def _try_to_cancel(self, order: dict, reason: str, since: str) -> None:
        try:
            self._cancel_working_order(order, reason, since)
        except Exception as exc:
            # One order's failure must not stop the others (code standards 3.4).
            logger.warning("Order %s not cancelled (%s): %s", order["client_order_id"], reason, exc)
            self._report_not_cancelled(order, reason, since, f"{exc}. Trying again at the next broker syncs")

    def _cancel_working_order(self, order: dict, reason: str, since: str) -> None:
        order_id = int(order["id"])
        if order["status"] == "queued":  # never sent to the broker
            with self.db.transaction():
                self.db.update_order_status(order_id, status="cancelled")
                self.db.insert_order_event(order_id, "cancelled", {"reason": reason})
            return
        moved = self._take_profit_move(order)
        if moved is not None:
            self._undo_sell(order, moved, reason, since)
            return

        broker_id = order["broker_order_id"]
        found = self.broker.get_order(broker_id) if broker_id else self.broker.find_by_client_id(order["client_order_id"])
        if found is None:
            self._report_not_cancelled(
                order, reason, since, "not found at the broker. Looking again at the next broker syncs"
            )
            return
        status = getattr(found, "status", None)
        status = str(getattr(status, "value", status)).lower()
        # A status we do not know counts as working: better a refused cancel than an order left alive.
        if status not in _NOTHING_TO_CANCEL:
            self.broker.cancel(broker_id or str(getattr(found, "broker_order_id", None) or found.id))
            self.db.insert_order_event(order_id, "cancel_requested", {"reason": reason})

    def _undo_sell(self, sell: dict, moved: dict[str, Any], reason: str, since: str) -> None:
        """Put back the target a PM sell had moved. Cancelling it would cancel the stop too."""
        if moved.get("original_target") is None:
            self._report_not_cancelled(
                sell, reason, since,
                "it moved the target of the position and the previous target is unknown. Left at the broker",
            )
            return
        if not self._is_live_take_profit(sell):
            return  # already over: the broker sync records how it ended
        bracket_id, target = moved["target_broker_order_id"], moved["original_target"]
        self.broker.modify_take_profit(bracket_id, Decimal(str(target)))
        with self.db.transaction():
            self._record_target(bracket_id, target, [], actor="system_halt")
            self.db.update_order_status(int(sell["id"]), status="cancelled")
            self.db.insert_order_event(
                int(sell["id"]), "cancelled", {"reason": reason, "restored_target": target}
            )

    def _report_not_cancelled(self, order: dict, reason: str, since: str, error: str) -> None:
        """Tell the user, once after ``since``, that an order may still be working at the broker."""
        already_told = self.db.connection.execute(
            "SELECT 1 FROM order_events WHERE order_id = ? AND event = 'cancel_failed' AND ts >= ?",
            (order["id"], since),
        ).fetchone()
        if already_told:
            return
        with self.db.transaction():
            self.db.insert_order_event(int(order["id"]), "cancel_failed", {"reason": reason, "error": error})
            self.db.add_inbox(
                "cancel_failed",
                f"{reason}, but the {order['side']} order {order['client_order_id']} on {order['ticker']} was not cancelled: {error}.",
            )

    def _record_unfilled_end(self, order: dict, filled: Decimal, price: Any, ts: str) -> None:
        """Record the filled part of an order that ended early; the next check of the stops says if it has none."""
        if self.trade_manager is None:
            return
        self._stops_checked_at = None  # its shares may have lost their stop: check at this sync
        order_id, ticker = int(order["id"]), order["ticker"]
        if order["side"] == "buy":
            known = self.db.connection.execute("SELECT 1 FROM trades WHERE entry_order_id = ?", (order_id,)).fetchone()
            if filled <= 0 or known:
                return
            self.trade_manager.record_entry_fill(order_id=order_id, fill_price=price, qty=filled, ts=ts, ticker=ticker)
            self.db.update_order_status(order_id, status="cancelled")  # record_entry_fill marks it filled
            return

        trade = self.trade_manager.get_open_trade(ticker)
        if trade is None:
            return
        remaining = Decimal(str(trade["qty"])) - Decimal(str(trade["closed_qty"] or 0))
        if filled >= remaining:
            self.trade_manager.record_exit_fill(
                trade_id=int(trade["id"]), exit_price=price, exit_reason="pm_sell", ts=ts, ticker=ticker
            )
            return
        if filled > 0:
            self.trade_manager.record_partial_exit(int(trade["id"]), filled, price, ts=ts)
