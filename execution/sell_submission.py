"""Portfolio Manager sells: the take profit of the open bracket moves to the selling price."""

from __future__ import annotations

import logging

from execution.order_draft import OrderDraft, parse_draft_json
from execution.order_types import Outcome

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
                {"target_broker_order_id": bracket_id, "limit_price": str(draft.limit_price)},
            )
        return Outcome(
            status="submitted",
            order_id=order_id,
            client_order_id=client_order_id,
            broker_order_id=take_profit_id,
            action=action,
        )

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
