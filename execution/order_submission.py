"""Sending accepted drafts to the broker, one active entry order per ticker and side."""

from __future__ import annotations

import logging
import uuid

from execution.order_draft import OrderDraft
from execution.order_types import (
    Outcome,
    draft_to_dict,
    gate_order_for,
    is_explicit_rejection,
)
from execution.risk_gate import (
    RiskGateContext,
    RiskGateResult,
    run_risk_gate,
)

logger = logging.getLogger(__name__)


class OrderSubmissionMixin:
    """Sending accepted drafts to the broker, one active entry order per ticker and side."""

    def process_accepted_order(
        self,
        ticker: str,
        action: str,
        draft: OrderDraft,
        ctx: RiskGateContext,
        client_order_id: str | None = None,
        proposal_id: int | None = None,
    ) -> Outcome:
        """Process PM-accepted order through Risk Gate, approval queue, and serialized send.

        Returns Outcome (e.g. deferred with reasons, pending approval, queued, or submitted).
        """
        with self._lock:
            # 1. Check system halt
            if self.halt.is_halted():
                return Outcome(
                    status="deferred",
                    reasons=("System is halted: all order submissions blocked",),
                    action=action,
                )

            # 2. Build GateOrder for Risk Gate evaluation
            sector = ctx.sector_map.get(ticker.upper(), "")
            try:
                gate_order = gate_order_for(draft, sector)
            except ValueError as exc:
                return Outcome(status="deferred", reasons=(str(exc),), action=action)

            # 3. Evaluate Risk Gate
            gate_res: RiskGateResult = run_risk_gate(gate_order, ctx)
            if not gate_res.allowed:
                return Outcome(
                    status="deferred",
                    reasons=gate_res.reasons,
                    action=action,
                )

            # 4. Determine client_order_id
            cid = client_order_id or (
                f"ord-{ticker.lower()}-{draft.side}-{draft.draft_hash[:8]}-{uuid.uuid4().hex[:6]}"
            )

            # 5. Check if order with this client_order_id already exists in DB (idempotency)
            existing_db = self.db.get_order_by_client_id(cid)
            draft_dict = draft_to_dict(draft)

            if existing_db is not None:
                order_id = int(existing_db["id"])
                # If already submitted or terminal, submit/reconcile directly
                return self._submit_order_locked(order_id, ticker, draft, cid, action)

            # 5b. One active entry order per (ticker, side): deduplicate or replace.
            # A ticker+side may not have more than one active, unfilled order.
            active = self._find_active_order(ticker, draft.side)
            if active is not None and not self._is_spent_take_profit_move(active, ticker, draft.draft_hash):
                active_id = int(active["id"])
                if active["draft_hash"] == draft.draft_hash:
                    # Idempotent: same draft already active, return existing outcome.
                    return Outcome(
                        status=active["status"],
                        order_id=active_id,
                        client_order_id=active["client_order_id"],
                        broker_order_id=active["broker_order_id"],
                        action=action,
                    )
                # Different draft: cancel/supersede the old order, then fall through
                # to create and submit the new one below.
                replace_result = self._replace_active_order(active, draft, ticker, action, cid)
                if replace_result is not None:
                    return replace_result

            # 6. Approval Queue
            if self.approval_mode == "manual":
                order_id = self.db.insert_order(
                    ticker=ticker.upper(),
                    side=draft.side,
                    draft=draft_dict,
                    draft_hash=draft.draft_hash,
                    approval_status="pending",
                    client_order_id=cid,
                    status="pending",
                    proposal_id=proposal_id,
                )
                self.db.insert_order_event(
                    order_id,
                    "created",
                    {"approval_status": "pending", "draft_hash": draft.draft_hash},
                )
                if self.event_log is not None:
                    self.event_log.append(
                        type="order.created",
                        subject=f"order:{order_id}",
                        payload={
                            "order_id": order_id,
                            "ticker": ticker.upper(),
                            "side": draft.side,
                            "status": "pending_approval",
                            "client_order_id": cid,
                        },
                        actor="order_flow",
                    )
                return Outcome(
                    status="pending",
                    order_id=order_id,
                    client_order_id=cid,
                    action=action,
                )

            # Mode 'auto': store and send immediately
            order_id = self.db.insert_order(
                ticker=ticker.upper(),
                side=draft.side,
                draft=draft_dict,
                draft_hash=draft.draft_hash,
                approval_status="auto",
                client_order_id=cid,
                status="pending",
                proposal_id=proposal_id,
            )
            self.db.insert_order_event(
                order_id,
                "created",
                {"approval_status": "auto", "draft_hash": draft.draft_hash},
            )
            if self.event_log is not None:
                self.event_log.append(
                    type="order.created",
                    subject=f"order:{order_id}",
                    payload={
                        "order_id": order_id,
                        "ticker": ticker.upper(),
                        "side": draft.side,
                        "status": "pending",
                        "client_order_id": cid,
                    },
                    actor="order_flow",
                )

            return self._submit_order_locked(order_id, ticker, draft, cid, action)

    def _submit_order_locked(
        self,
        order_id: int,
        ticker: str,
        draft: OrderDraft,
        client_order_id: str,
        action: str,
    ) -> Outcome:
        """Internal submission method, must be called with self._lock held."""
        # 1. Re-check halt
        if self.halt.is_halted():
            with self.db.transaction():
                self.db.update_order_status(order_id, status="deferred")
                self.db.insert_order_event(
                    order_id, "blocked", {"reason": "System is halted"}
                )
            return Outcome(
                status="deferred",
                order_id=order_id,
                client_order_id=client_order_id,
                reasons=("System is halted",),
                action=action,
            )

        # 2. Check broker idempotency (find_by_client_id)
        try:
            existing = self.broker.find_by_client_id(client_order_id)
        except Exception as exc:
            logger.debug("find_by_client_id before submit failed for %s: %s", client_order_id, exc)
            existing = None
        if existing is not None:
            broker_order_id = getattr(
                existing,
                "broker_order_id",
                getattr(existing, "id", str(existing)),
            )
            broker_status = getattr(existing, "status", "submitted")
            # Always "submitted": sync_broker_orders then applies fills and cancellations.
            with self.db.transaction():
                self.db.update_order_status(
                    order_id, status="submitted", broker_order_id=broker_order_id
                )
                self.db.insert_order_event(
                    order_id, "reconciled", {"broker_order_id": broker_order_id, "status": broker_status}
                )
            return Outcome(
                status="submitted",
                order_id=order_id,
                client_order_id=client_order_id,
                broker_order_id=broker_order_id,
                action=action,
            )

        # 3. Handle Sell vs Buy
        # NOTE: Alpaca accepts DAY limit/bracket orders at any time and holds
        # them until the next session, so orders are submitted to the broker
        # immediately regardless of market state. No local "queued" hold.
        if draft.side == "sell":
            try:
                open_broker_order_id = self._find_open_bracket_order_id(ticker)
            except Exception as exc:
                logger.warning("Open orders of %s unreadable; sell %s deferred: %s", ticker, client_order_id, exc)
                reason = f"Open bracket order unknown, broker unreadable: {exc}"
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
            if open_broker_order_id:
                try:
                    self.broker.modify_take_profit(open_broker_order_id, draft.limit_price)
                except Exception as exc:
                    logger.warning("Take profit of %s not moved for sell %s: %s", ticker, client_order_id, exc)
                    reason = f"Take profit not moved, or outcome unknown: {exc}"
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
                with self.db.transaction():
                    self._supersede_take_profit_moves(ticker, order_id)
                    self.db.update_order_status(
                        order_id, status="submitted", broker_order_id=open_broker_order_id
                    )
                    self.db.insert_order_event(
                        order_id,
                        "tp_modified_for_sell",
                        {
                            "target_broker_order_id": open_broker_order_id,
                            "limit_price": str(draft.limit_price),
                        },
                    )
                return Outcome(
                    status="submitted",
                    order_id=order_id,
                    client_order_id=client_order_id,
                    broker_order_id=open_broker_order_id,
                    action=action,
                )
            else:
                with self.db.transaction():
                    self.db.update_order_status(order_id, status="deferred")
                    self.db.insert_order_event(
                        order_id,
                        "deferred",
                        {"reason": "No open bracket order found to modify take profit"},
                    )
                return Outcome(
                    status="deferred",
                    order_id=order_id,
                    client_order_id=client_order_id,
                    reasons=("No open bracket order found to modify take profit for sell",),
                    action=action,
                )

        # 5. Buy: submit bracket limit order (never market)
        if draft.stop is None or draft.take_profit is None:
            raise ValueError("Buy bracket order requires non-null stop and take_profit")

        with self.db.transaction():
            self.db.update_order_status(order_id, status="submitting")

        try:
            broker_order_id = self.broker.submit_bracket(
                client_order_id=client_order_id,
                symbol=draft.symbol,
                side=draft.side,
                qty=draft.quantity,
                limit_price=draft.limit_price,
                take_profit=draft.take_profit,
                stop_loss=draft.stop,
            )
        except Exception as exc:
            logger.error("Broker submit exception for %s: %s", client_order_id, exc)

            # 1. Check if broker actually created the order before the error
            existing = None
            try:
                existing = self.broker.find_by_client_id(client_order_id)
            except Exception as find_exc:
                logger.debug("find_by_client_id failed after submit error for %s: %s", client_order_id, find_exc)

            if existing is not None:
                b_id = getattr(existing, "broker_order_id", getattr(existing, "id", str(existing)))
                with self.db.transaction():
                    self.db.update_order_status(order_id, status="submitted", broker_order_id=str(b_id))
                    self.db.insert_order_event(order_id, "submitted", {"broker_order_id": str(b_id)})
                return Outcome(
                    status="submitted",
                    order_id=order_id,
                    client_order_id=client_order_id,
                    broker_order_id=str(b_id),
                    action=action,
                )

            # 2. Check if this is an explicit 4xx / rejection error
            if is_explicit_rejection(exc):
                with self.db.transaction():
                    self.db.update_order_status(order_id, status="rejected")
                    self.db.insert_order_event(order_id, "broker_error", {"error": str(exc), "rejected": True})
                return Outcome(
                    status="rejected",
                    order_id=order_id,
                    client_order_id=client_order_id,
                    reasons=(f"Broker rejected: {exc}",),
                    action=action,
                )

            # 3. Ambiguous network error / timeout -> stays submitting without broker_order_id
            with self.db.transaction():
                self.db.insert_order_event(order_id, "broker_error", {"error": str(exc), "rejected": False})
            return Outcome(
                status="submitting",
                order_id=order_id,
                client_order_id=client_order_id,
                reasons=(f"Broker submit outcome unknown: {exc}",),
                action=action,
            )
        with self.db.transaction():
            self.db.update_order_status(
                order_id, status="submitted", broker_order_id=broker_order_id
            )
            self.db.insert_order_event(
                order_id, "submitted", {"broker_order_id": broker_order_id}
            )
        return Outcome(
            status="submitted",
            order_id=order_id,
            client_order_id=client_order_id,
            broker_order_id=broker_order_id,
            action=action,
        )

