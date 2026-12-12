"""Manual approval and rejection of pending orders, expiry and release of queued orders."""

from __future__ import annotations

import logging
from decimal import Decimal

from execution.order_draft import OrderDraft, parse_draft_json
from execution.order_types import (
    Outcome,
    draft_from_dict,
)
from execution.risk_gate import (
    GateOrder,
    RiskGateContext,
    run_risk_gate,
)
from storage.office_db import utc_now_iso

logger = logging.getLogger(__name__)


class OrderApprovalsMixin:
    """Manual approval and rejection of pending orders, expiry and release of queued orders."""

    def approve(
        self,
        order_id: int,
        current_draft: OrderDraft | None = None,
        ctx: RiskGateContext | None = None,
    ) -> Outcome:
        """Approve a pending order.

        Approval fails if the draft hash changed.
        The Risk Gate is re-run on approval with fresh portfolio context.
        """
        with self._lock:
            order = self.db.get_order(order_id)
            if not order or order["approval_status"] != "pending":
                return Outcome(
                    status="deferred",
                    reasons=(f"Order {order_id} is not pending approval",),
                )

            # Check draft hash
            if current_draft is not None:
                if current_draft.draft_hash != order["draft_hash"]:
                    self.db.update_order_status(
                        order_id, status="rejected", approval_status="rejected"
                    )
                    self.db.insert_order_event(
                        order_id, "rejected", {"reason": "Draft hash changed"}
                    )
                    self.db.add_inbox(
                        "order_rejected",
                        f"Order {order['client_order_id']} approval failed: draft hash changed",
                    )
                    return Outcome(
                        status="deferred",
                        order_id=order_id,
                        reasons=("Draft hash changed",),
                    )

            # Reconstruct draft if needed
            draft = current_draft
            if draft is None:
                draft = draft_from_dict(parse_draft_json(order["draft_json"]))

            # Re-run Risk Gate if fresh context provided
            if ctx is not None:
                sector = ctx.sector_map.get(order["ticker"], "")
                if draft.side == "buy":
                    gate_order = GateOrder(
                        symbol=draft.symbol,
                        side="buy",
                        quantity=draft.quantity,
                        entry=draft.entry,
                        stop=draft.stop if draft.stop is not None else Decimal("1"),
                        take_profit=draft.take_profit
                        if draft.take_profit is not None
                        else Decimal("1"),
                        sector=sector,
                    )
                else:
                    gate_order = GateOrder(
                        symbol=draft.symbol,
                        side="sell",
                        quantity=draft.quantity,
                        entry=draft.entry,
                        stop=draft.entry,
                        take_profit=draft.entry,
                        sector=sector,
                    )

                gate_res = run_risk_gate(gate_order, ctx)
                if not gate_res.allowed:
                    self.db.update_order_status(
                        order_id, status="deferred", approval_status="rejected"
                    )
                    self.db.insert_order_event(
                        order_id,
                        "risk_gate_blocked",
                        {"reasons": list(gate_res.reasons)},
                    )
                    return Outcome(
                        status="deferred",
                        order_id=order_id,
                        reasons=gate_res.reasons,
                    )

            # Mark approved locally in Tx 1
            with self.db.transaction():
                self.db.update_order_status(
                    order_id, status="submitting", approval_status="approved"
                )
                self.db.insert_order_event(order_id, "approved")
                if self.event_log is not None:
                    self.event_log.append(
                        type="order.approved",
                        subject=f"order:{order_id}",
                        payload={"order_id": order_id, "status": "approved"},
                        actor="order_flow",
                    )

            # Submit order outside Tx 1
            return self._submit_order_locked(
                order_id, order["ticker"], draft, order["client_order_id"], order["side"]
            )

    def reject(self, order_id: int, reason: str = "") -> Outcome:
        """Reject a pending order in the approval queue."""
        with self._lock:
            order = self.db.get_order(order_id)
            if not order:
                return Outcome(
                    status="deferred", reasons=(f"Order {order_id} not found",)
                )

            ts = utc_now_iso()
            rej_reason = reason or "User rejected order"
            self.db.update_order_status(
                order_id, status="rejected", approval_status="rejected"
            )
            self.db.insert_order_event(order_id, "rejected", {"reason": rej_reason}, ts=ts)
            self.db.add_inbox(
                "order_rejected",
                f"Order {order['client_order_id']} rejected: {rej_reason}",
                ts=ts,
            )
            if self.event_log is not None:
                self.event_log.append(
                    type="order.rejected",
                    subject=f"order:{order_id}",
                    payload={"order_id": order_id, "reason": rej_reason},
                    actor="order_flow",
                )
            # US 62: Write auto-deferral with reason to PM chat so PM takes it into account
            pm_chat_id = self.db.get_or_create_chat("portfolio_manager", order["ticker"])
            self.db.append_message(
                chat_id=pm_chat_id,
                author="system",
                text=f"Auto-deferred: order rejected. Reason: {rej_reason}",
                kind="original",
                ts=ts,
            )
            return Outcome(
                status="deferred",
                order_id=order_id,
                reasons=(rej_reason,),
            )

    def expire_pending(self, now: str | None = None) -> list[int]:
        """Expire all pending orders at end of session as deferrals."""
        with self._lock:
            ts = now or utc_now_iso()
            rows = self.db.connection.execute(
                "SELECT id, ticker, client_order_id FROM orders WHERE approval_status = 'pending'"
            ).fetchall()
            expired_ids: list[int] = []
            for row in rows:
                oid = int(row["id"])
                cid = row["client_order_id"]
                ticker = row["ticker"]
                self.db.update_order_status(
                    oid, status="expired", approval_status="expired"
                )
                self.db.insert_order_event(
                    oid,
                    "expired",
                    {"reason": "Pending order expired at end of session"},
                    ts=ts,
                )
                self.db.add_inbox(
                    "order_expired",
                    f"Pending order {cid} for {ticker} expired at end of session",
                    ts=ts,
                )
                expired_ids.append(oid)
            return expired_ids

    def release_queued(self, now: str | None = None) -> list[Outcome]:
        """Release queued orders regardless of market state.

        Alpaca accepts DAY limit/bracket orders at any time and holds them until
        the next session, so queued orders are submitted to the broker right away
        (the broker queues them). Before submitting, de-duplicate the queued set:
        keep only the newest order per (ticker, side) and mark older ones
        ``superseded``.
        """
        with self._lock:
            if self.halt.is_halted():
                return []

            rows = self.db.connection.execute(
                """
                SELECT id, ticker, side, draft_json, client_order_id
                FROM orders
                WHERE status = 'queued'
                ORDER BY id ASC
                """
            ).fetchall()

            # De-duplicate: keep only the newest queued order per (ticker, side).
            newest_by_key: dict[tuple[str, str], dict] = {}
            superseded_ids: list[int] = []
            for row in rows:
                key = (row["ticker"], row["side"])
                if key in newest_by_key:
                    superseded_ids.append(int(newest_by_key[key]["id"]))
                newest_by_key[key] = row

            ts = utc_now_iso()
            with self.db.transaction():
                for oid in superseded_ids:
                    self.db.update_order_status(oid, status="superseded")
                    self.db.insert_order_event(
                        oid,
                        "superseded",
                        {"reason": "Duplicate queued order superseded by newer one"},
                        ts=ts,
                    )

            outcomes: list[Outcome] = []
            for row in newest_by_key.values():
                order_id = int(row["id"])
                ticker = row["ticker"]
                cid = row["client_order_id"]
                side = row["side"]
                draft = draft_from_dict(parse_draft_json(row["draft_json"]))
                outcome = self._submit_order_locked(order_id, ticker, draft, cid, side)
                outcomes.append(outcome)
            return outcomes
