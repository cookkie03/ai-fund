"""Portfolio Manager sells: the take profit of the open bracket moves to the selling price."""

from __future__ import annotations

import json
import logging
from typing import Any

from execution.order_draft import OrderDraft, parse_draft_json
from execution.order_types import Outcome
from storage.office_db import utc_now_iso

logger = logging.getLogger(__name__)


class SellSubmissionMixin:
    """Portfolio Manager sells: the take profit of the open bracket moves to the selling price."""

    def _submit_sell_locked(
        self, order_id: int, ticker: str, draft: OrderDraft, client_order_id: str, action: str
    ) -> Outcome:
        """Move the bracket's take profit to the selling price; must be called with self._lock held.

        The stop stays where it is. The sell is stored with the id of the take-profit order, so
        the broker sync follows it like any other order.
        """

        def deferred(reason: str) -> Outcome:
            with self.db.transaction():
                self.db.update_order_status(order_id, status="deferred")
                self.db.insert_order_event(order_id, "deferred", {"reason": reason})
            return Outcome(
                status="deferred",
                order_id=order_id,
                client_order_id=client_order_id,
                reasons=(reason,),
                action=action,
            )

        earlier_sells = self._live_sells(ticker, except_id=order_id)
        try:
            if any(self._is_live_manual_close(sell) for sell in earlier_sells):
                return deferred("A manual close of this position is already in progress")
            bracket_id = self._find_open_bracket_order_id(ticker)
        except Exception as exc:
            logger.warning("Open orders of %s unreadable; sell %s deferred: %s", ticker, client_order_id, exc)
            return deferred(f"Open orders unknown, broker unreadable: {exc}")
        if not bracket_id:
            return deferred("No open bracket order found to modify take profit for sell")

        try:
            take_profit_id = self.broker.modify_take_profit(bracket_id, draft.limit_price)
        except Exception as exc:
            logger.warning("Take profit of %s not moved; sell %s deferred: %s", ticker, client_order_id, exc)
            return deferred(f"The broker did not confirm the new take profit: {exc}")

        with self.db.transaction():
            for sell in earlier_sells:
                self.db.update_order_status(int(sell["id"]), status="superseded")
                self.db.insert_order_event(
                    int(sell["id"]), "superseded", {"replaced_by_client_order_id": client_order_id}
                )
            self.db.update_order_status(order_id, status="submitted", broker_order_id=take_profit_id)
            self.db.insert_order_event(
                order_id,
                "tp_modified_for_sell",
                {
                    "target_broker_order_id": bracket_id,
                    "limit_price": str(draft.limit_price),
                    "original_target": self._record_target(bracket_id, float(draft.limit_price), earlier_sells),
                },
            )
        return Outcome(
            status="submitted",
            order_id=order_id,
            client_order_id=client_order_id,
            broker_order_id=take_profit_id,
            action=action,
        )

    def _record_target(
        self, bracket_id: str, target: float, earlier_sells: list[dict], actor: str = "portfolio_manager"
    ) -> float | None:
        """Store the new target in the open trade; return the target it had before any sell moved it."""
        trade = self.db.connection.execute(
            "SELECT t.* FROM trades t JOIN orders o ON o.id = t.entry_order_id "
            "WHERE t.closed_ts IS NULL AND o.broker_order_id = ?",
            (bracket_id,),
        ).fetchone()
        if trade is None:
            return None
        events = json.loads(trade["events_json"]) if trade["events_json"] else []
        events.append({"ts": utc_now_iso(), "event": "exit_levels_updated", "actor": actor,
                       "new_stop": None, "new_target": target})
        self.db.update_trade_levels(int(trade["id"]), target_price=target, events=events)

        original = trade["target_price"]
        for sell in earlier_sells:
            moved = self._take_profit_move(sell)
            # A target that differs from the sell's price was moved by the user: that one is the original.
            if moved and "original_target" in moved and original == float(moved["limit_price"]):
                original = moved["original_target"]
        return original

    def _take_profit_move(self, sell: dict) -> dict[str, Any] | None:
        """What a PM sell recorded when it moved the take profit; None for any other sell."""
        row = self.db.connection.execute(
            "SELECT detail_json FROM order_events WHERE order_id = ? AND event = 'tp_modified_for_sell' "
            "ORDER BY id DESC LIMIT 1",
            (sell["id"],),
        ).fetchone()
        return json.loads(row["detail_json"]) if row else None

    def _is_live_take_profit(self, sell: dict) -> bool:
        """Whether a PM sell is still the working take profit of the open bracket; an unreadable broker raises."""
        moved = self._take_profit_move(sell)
        if moved is None or moved["target_broker_order_id"] != self._find_open_bracket_order_id(sell["ticker"]):
            return False
        order = self.broker.get_order(sell["broker_order_id"])
        raw = getattr(order, "status", None)
        raw = str(getattr(raw, "value", raw)).lower()
        # A replaced order is over, even if the map calls it "submitted" for an entry.
        return raw != "replaced" and self._BROKER_STATUS_MAP.get(raw) == "submitted"

    def _live_sells(self, ticker: str, except_id: int) -> list[dict]:
        """The other sells of a ticker already sent, or being sent, to the broker."""
        rows = self.db.connection.execute(
            "SELECT * FROM orders WHERE ticker = ? AND side = 'sell' "
            "AND status IN ('submitted', 'submitting') AND id != ?",
            (ticker.upper(), except_id),
        ).fetchall()
        return [dict(row) for row in rows]

    def _is_live_manual_close(self, sell: dict) -> bool:
        """Whether a sell is a close asked by the user that the broker has; an unreadable broker raises."""
        if parse_draft_json(sell["draft_json"]).get("kind") != "manual_close":
            return False
        return bool(sell["broker_order_id"]) or self.broker.find_by_client_id(sell["client_order_id"]) is not None

    def _find_open_bracket_order_id(self, ticker: str) -> str | None:
        """Find the broker order ID of the active bracket order for a ticker."""
        row = self.db.connection.execute(
            """
            SELECT broker_order_id FROM orders
            WHERE ticker = ? AND side = 'buy' AND broker_order_id IS NOT NULL
              AND status IN ('submitted', 'open', 'filled')
            ORDER BY id DESC LIMIT 1
            """,
            (ticker.upper(),),
        ).fetchone()
        if row and row["broker_order_id"]:
            return str(row["broker_order_id"])

        open_orders = self.broker.get_open_orders(ticker.upper())
        if open_orders:
            first = open_orders[0]
            return str(getattr(first, "broker_order_id", getattr(first, "id", "")))
        return None

    def _finish_sells_of_closed_trades(self) -> None:
        """Give a final status to PM sells (a moved take profit) once their trade is closed."""
        sells = self.db.connection.execute(
            "SELECT id, ticker, created_ts FROM orders WHERE status = 'submitted' "
            "AND id IN (SELECT order_id FROM order_events WHERE event = 'tp_modified_for_sell')"
        ).fetchall()
        for sell in sells:
            trade = self.db.connection.execute(
                # The trade that was open when the sell was created, not a newer one. julianday
                # because the broker and the office write times in different formats.
                "SELECT closed_ts, exit_reason FROM trades WHERE ticker = ? "
                "AND julianday(opened_ts) <= julianday(?) ORDER BY id DESC LIMIT 1",
                (sell["ticker"], sell["created_ts"]),
            ).fetchone()
            if trade is None or trade["closed_ts"] is None:
                continue
            status = "filled" if trade["exit_reason"] == "tp" else "cancelled"
            with self.db.transaction():
                self.db.update_order_status(sell["id"], status=status)
                self.db.insert_order_event(sell["id"], status, {"exit_reason": trade["exit_reason"]})
