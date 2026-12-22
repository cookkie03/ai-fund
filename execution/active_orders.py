"""Finding and superseding the one active entry order per ticker and side."""

from __future__ import annotations

import logging
from decimal import Decimal

from execution.order_draft import OrderDraft
from execution.order_types import (
    Outcome,
)
from storage.office_db import utc_now_iso

logger = logging.getLogger(__name__)


class ActiveOrdersMixin:
    """Finding and superseding the one active entry order per ticker and side."""

    def _find_active_order(self, ticker: str, side: str) -> dict | None:
        """Return the newest active (not yet filled/terminal) order for (ticker, side).

        Active statuses are those that still represent an open intention at the
        broker or locally: pending approval, submitting, submitted, queued.
        """
        row = self.db.connection.execute(
            """
            SELECT * FROM orders
            WHERE ticker = ? AND side = ?
              AND status IN ('pending', 'submitted', 'submitting', 'queued')
            ORDER BY id DESC LIMIT 1
            """,
            (ticker.upper(), side.lower()),
        ).fetchone()
        return dict(row) if row else None

    def _is_spent_take_profit_move(self, active: dict, ticker: str, draft_hash: str) -> bool:
        """True when ``active`` is an earlier PM sell that a new sell can simply overtake.

        Such a sell has no order of its own at the broker: it carries the id of the bracket whose
        take profit it moved. The exception is the same draft on the same bracket, already done.
        """
        moved = self.db.connection.execute(
            "SELECT 1 FROM order_events WHERE order_id = ? AND event = 'tp_modified_for_sell'", (active["id"],)
        ).fetchone()
        if moved is None:
            return False
        if active["draft_hash"] != draft_hash:
            return True
        return active["broker_order_id"] != self._find_open_bracket_order_id(ticker)

    def _supersede_take_profit_moves(self, ticker: str, new_order_id: int) -> None:
        """Retire the earlier PM sells of a ticker, once the broker holds the new take profit."""
        rows = self.db.connection.execute(
            """
            SELECT id FROM orders
            WHERE ticker = ? AND side = 'sell' AND status = 'submitted' AND id != ?
              AND id IN (SELECT order_id FROM order_events WHERE event = 'tp_modified_for_sell')
            """,
            (ticker.upper(), new_order_id),
        ).fetchall()
        for row in rows:
            self.db.update_order_status(int(row["id"]), status="superseded")
            self.db.insert_order_event(int(row["id"]), "superseded", {"replaced_by_order_id": new_order_id})

    def _replace_active_order(
        self,
        active: dict,
        draft: OrderDraft,
        ticker: str,
        action: str,
        cid: str,
    ) -> Outcome | None:
        """Replace an active unfilled order with a new draft.

        Cancels the old order at the broker (when it has a broker_order_id),
        marks it locally ``superseded`` with an event referencing the new order,
        and returns ``None`` so the caller proceeds to create the new order.

        Returns a deferred ``Outcome`` (and creates nothing) when the old order
        is partially filled or the broker cancel fails.
        """
        old_id = int(active["id"])
        old_broker_id = active["broker_order_id"]

        # Guard: replace only an order we positively know is unfilled. An
        # unreadable broker state is treated as unknown, never as "unfilled".
        if old_broker_id:
            try:
                broker_order = self.broker.get_order(old_broker_id)
            except Exception as exc:
                logger.warning("Cannot read order %s before replacing it: %s", old_broker_id, exc)
                broker_order = None
            if broker_order is None:
                return Outcome(
                    status="deferred",
                    order_id=old_id,
                    reasons=("Existing order state unknown at the broker; refusing to replace",),
                    action=action,
                )
            filled_qty = getattr(
                broker_order,
                "filled_quantity",
                getattr(broker_order, "filled_qty", Decimal("0")),
            )
            if Decimal(str(filled_qty or 0)) > 0:
                return Outcome(
                    status="deferred",
                    order_id=old_id,
                    reasons=("Existing order is partially filled; refusing to replace",),
                    action=action,
                )

        # Cancel the old order at the broker.
        if old_broker_id:
            try:
                self.broker.cancel(old_broker_id)
            except Exception as exc:
                logger.warning("Broker cancel failed for order %s: %s", old_broker_id, exc)
                return Outcome(
                    status="deferred",
                    order_id=old_id,
                    reasons=("Broker cancel failed for existing order",),
                    action=action,
                )

        # Mark the old order superseded, referencing the new client order id.
        ts = utc_now_iso()
        with self.db.transaction():
            self.db.update_order_status(old_id, status="superseded")
            self.db.insert_order_event(
                old_id,
                "superseded",
                {
                    "reason": "Replaced by new order for same ticker+side",
                    "replaced_by_client_order_id": cid,
                },
                ts=ts,
            )

        return None  # proceed to create the new order
