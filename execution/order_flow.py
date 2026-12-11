"""Order flow execution: Risk Gate, approval queue, serialized submission, idempotency, and halt."""

from __future__ import annotations

import json
import logging
import threading
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Literal, Protocol, runtime_checkable

from execution.order_draft import OrderDraft, parse_draft_json
from execution.risk_gate import (
    GateOrder,
    RiskGateContext,
    RiskGateResult,
    run_risk_gate,
)
from storage.office_db import OfficeDB, utc_now_iso

logger = logging.getLogger(__name__)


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

    def modify_take_profit(self, broker_order_id: str, take_profit: Decimal) -> None:
        """Modify take profit price on an active bracket order."""
        ...

    def cancel(self, broker_order_id: str) -> None:
        """Cancel an open order by broker order ID."""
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


def _is_explicit_rejection(exc: Exception) -> bool:
    """Only classify structured, definitive client errors as rejection."""
    status = getattr(exc, "status_code", None)
    if status is None:
        status = getattr(getattr(exc, "response", None), "status_code", None)
    return isinstance(status, int) and 400 <= status < 500 and status not in (408, 409, 425, 429)


class SystemHalt:
    """Manages system halt state stored durably in OfficeDB."""

    def __init__(
        self,
        db: OfficeDB,
        broker: BracketBroker | None = None,
        event_log: Any = None,
    ) -> None:
        self._db = db
        self._broker = broker
        self._event_log = event_log
        self._init_db()

    def _init_db(self) -> None:
        with self._db.transaction():
            self._db.connection.execute(
                """
                CREATE TABLE IF NOT EXISTS system_state (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_ts TEXT NOT NULL
                )
                """
            )

    def is_halted(self) -> bool:
        row = self._db.connection.execute(
            "SELECT value FROM system_state WHERE key = 'halted'"
        ).fetchone()
        if not row:
            return False
        return row["value"] == "1"

    def __call__(self, cancel_open: bool = True) -> None:
        """Allow halt(cancel_open=True) directly on the Halt instance."""
        self.halt(cancel_open=cancel_open)

    def halt(self, cancel_open: bool = True) -> None:
        ts = utc_now_iso()
        with self._db.transaction():
            self._db.connection.execute(
                """
                INSERT INTO system_state (key, value, updated_ts)
                VALUES ('halted', '1', ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_ts = excluded.updated_ts
                """,
                (ts,),
            )
            self._db.add_inbox("halt", "System halted: trading stopped", ts=ts)
            if self._event_log is not None:
                self._event_log.append(
                    type="halt.changed",
                    subject="halt",
                    payload={"halted": True, "cancel_open": cancel_open},
                    actor="system",
                )

        if cancel_open and self._broker is not None:
            # Cancel open orders
            rows = self._db.connection.execute(
                """
                SELECT id, broker_order_id, client_order_id, status
                FROM orders
                WHERE status IN ('submitted', 'open', 'queued')
                """
            ).fetchall()
            for row in rows:
                order_id = row["id"]
                b_id = row["broker_order_id"]
                if b_id:
                    try:
                        self._broker.cancel(b_id)
                    except Exception:
                        pass
                self._db.update_order_status(order_id, status="cancelled")
                self._db.insert_order_event(
                    order_id,
                    "cancelled",
                    {"reason": "System halt"},
                    ts=ts,
                )

    def resume(self) -> None:
        ts = utc_now_iso()
        with self._db.transaction():
            self._db.connection.execute(
                """
                INSERT INTO system_state (key, value, updated_ts)
                VALUES ('halted', '0', ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_ts = excluded.updated_ts
                """,
                (ts,),
            )
            self._db.add_inbox("resume", "System resumed: trading allowed", ts=ts)
            if self._event_log is not None:
                self._event_log.append(
                    type="halt.changed",
                    subject="halt",
                    payload={"halted": False},
                    actor="system",
                )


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

    @property
    def is_superseded(self) -> bool:
        return self.status == "superseded"


def _draft_to_dict(draft: OrderDraft) -> dict[str, Any]:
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
    }


def _draft_from_dict(d: dict[str, Any]) -> OrderDraft:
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
    )


class OrderFlow:
    """Coordinates accepted order processing, risk gating, approval, and broker submission."""

    def __init__(
        self,
        db: OfficeDB,
        broker: BracketBroker,
        halt: SystemHalt | None = None,
        approval_mode: Literal["auto", "manual"] = "auto",
        is_market_open: Callable[[], bool] | None = None,
        event_log: Any = None,
        trade_manager: Any | None = None,
        broker_reader: Any | None = None,
    ) -> None:
        self.db = db
        self.broker = broker
        self.broker_reader = broker_reader
        self.event_log = event_log
        self.trade_manager = trade_manager
        self.halt = halt or SystemHalt(db, broker, event_log=event_log)
        self.approval_mode: Literal["auto", "manual"] = approval_mode
        self._is_market_open_fn = is_market_open
        self._lock = threading.RLock()

    def is_market_open(self) -> bool:
        if self._is_market_open_fn is not None:
            return bool(self._is_market_open_fn())
        if hasattr(self.broker, "is_market_open"):
            return bool(self.broker.is_market_open())
        return True

    def process_accepted_order(
        self,
        ticker: str,
        action: str,
        draft: OrderDraft,
        ctx: RiskGateContext,
        client_order_id: str | None = None,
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
                # Sell on open position
                # stop and take_profit must be positive in GateOrder.__post_init__
                gate_order = GateOrder(
                    symbol=draft.symbol,
                    side="sell",
                    quantity=draft.quantity,
                    entry=draft.entry,
                    stop=draft.entry,
                    take_profit=draft.entry,
                    sector=sector,
                )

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
            draft_dict = _draft_to_dict(draft)

            if existing_db is not None:
                order_id = int(existing_db["id"])
                # If already submitted or terminal, submit/reconcile directly
                return self._submit_order_locked(order_id, ticker, draft, cid, action)

            # 5b. One active entry order per (ticker, side): deduplicate or replace.
            # A ticker+side may not have more than one active, unfilled order.
            active = self._find_active_order(ticker, draft.side)
            if active is not None:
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
            status = getattr(existing, "status", "submitted")
            with self.db.transaction():
                self.db.update_order_status(
                    order_id, status=status, broker_order_id=broker_order_id
                )
                self.db.insert_order_event(
                    order_id, "reconciled", {"broker_order_id": broker_order_id, "status": status}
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
            open_broker_order_id = self._find_open_bracket_order_id(ticker)
            if open_broker_order_id:
                self.broker.modify_take_profit(open_broker_order_id, draft.limit_price)
                with self.db.transaction():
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
                status = getattr(existing, "status", "submitted")
                with self.db.transaction():
                    self.db.update_order_status(order_id, status=status, broker_order_id=str(b_id))
                    self.db.insert_order_event(order_id, "submitted", {"broker_order_id": str(b_id)})
                return Outcome(
                    status="submitted",
                    order_id=order_id,
                    client_order_id=client_order_id,
                    broker_order_id=str(b_id),
                    action=action,
                )

            # 2. Check if this is an explicit 4xx / rejection error
            if _is_explicit_rejection(exc):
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

    _BROKER_STATUS_MAP = {
        "new": "submitted",
        "accepted": "submitted",
        "pending_new": "submitted",
        "submitted": "submitted",
        "open": "submitted",
        "partially_filled": "submitted",
        "partial_fill": "submitted",
        "replaced": "submitted",
        "fill": "filled",
        "filled": "filled",
        "canceled": "cancelled",
        "cancelled": "cancelled",
        "expired": "expired",
        "rejected": "rejected",
        "done_for_day": "cancelled",
    }

    def apply_broker_update(self, update: Any) -> None:
        """Handle a broker TradeUpdate from the websocket stream.

        - Idempotent on (broker_order_id, event, timestamp).
        - Updates local order status, records order_event, emits order.status_changed.
        - Entry fill: calls trade_manager.record_entry_fill (emits trade.opened).
        - Exit fill (TP/SL/sell): calls trade_manager.record_exit_fill (emits trade.closed).
        - Handles 'canceled', 'expired', 'rejected', 'replaced', 'partial_fill'.
        """

        event_raw = getattr(update, "event", None)
        if event_raw is None and isinstance(update, dict):
            event_raw = update.get("event")
        event_str = str(getattr(event_raw, "value", event_raw) or "").lower().strip()

        order_obj = getattr(update, "order", None)
        if order_obj is None and isinstance(update, dict):
            order_obj = update.get("order")

        def _get_val(field: str, default: Any = None) -> Any:
            if isinstance(order_obj, dict):
                return order_obj.get(field, default)
            return getattr(order_obj, field, default)

        broker_order_id = str(_get_val("id") or _get_val("broker_order_id") or "")
        client_order_id = _get_val("client_order_id")
        symbol = str(_get_val("symbol") or "").upper()
        raw_side = _get_val("side")
        side = str(getattr(raw_side, "value", raw_side) or "").lower()
        raw_type = _get_val("type") or _get_val("order_type")
        order_type = str(getattr(raw_type, "value", raw_type) or "").lower()
        explicit_exit_reason = _get_val("exit_reason") or getattr(update, "exit_reason", None)
        if explicit_exit_reason is None and isinstance(update, dict):
            explicit_exit_reason = update.get("exit_reason")

        ts = getattr(update, "timestamp", None)
        if ts is None and isinstance(update, dict):
            ts = update.get("timestamp")
        ts_str = str(ts) if ts is not None else utc_now_iso()

        price = getattr(update, "price", None)
        if price is None and isinstance(update, dict):
            price = update.get("price")
        if price is None:
            price = _get_val("filled_avg_price") or _get_val("limit_price")

        qty = getattr(update, "qty", None)
        if qty is None and isinstance(update, dict):
            qty = update.get("qty")
        if qty is None:
            qty = _get_val("filled_qty") or _get_val("quantity") or _get_val("qty")

        # 1. Find local order
        local_order = None
        if client_order_id:
            local_order = self.db.connection.execute(
                "SELECT * FROM orders WHERE client_order_id = ?", (str(client_order_id),)
            ).fetchone()
        if not local_order and broker_order_id:
            local_order = self.db.connection.execute(
                "SELECT * FROM orders WHERE broker_order_id = ?", (str(broker_order_id),)
            ).fetchone()

        # Idempotency check for local order:
        if local_order:
            order_id = int(local_order["id"])
            existing_event = self.db.connection.execute(
                "SELECT id FROM order_events WHERE order_id = ? AND event = ? AND ts = ?",
                (order_id, event_str, ts_str),
            ).fetchone()
            if existing_event:
                return

        # 2. Update order if found
        if local_order:
            order_id = int(local_order["id"])
            new_status = self._BROKER_STATUS_MAP.get(event_str)
            if not new_status:
                raw_status = str(
                    getattr(_get_val("status"), "value", _get_val("status")) or ""
                ).lower()
                new_status = self._BROKER_STATUS_MAP.get(raw_status, local_order["status"])

            with self.db.transaction():
                if new_status and new_status != local_order["status"]:
                    self.db.update_order_status(order_id, status=new_status)
                self.db.insert_order_event(
                    order_id,
                    event_str,
                    {
                        "broker_order_id": broker_order_id,
                        "broker_event": event_str,
                        "price": float(price) if price is not None else None,
                        "qty": float(qty) if qty is not None else None,
                    },
                    ts=ts_str,
                )
                if self.event_log is not None:
                    self.event_log.append(
                        type="order.status_changed",
                        subject=f"order:{order_id}",
                        payload={
                            "order_id": order_id,
                            "status": new_status or local_order["status"],
                            "broker_order_id": broker_order_id,
                            "event": event_str,
                            "price": float(price) if price is not None else None,
                            "qty": float(qty) if qty is not None else None,
                            "ts": ts_str,
                        },
                        actor="broker_stream",
                    )

            # Check if this fill is an entry fill
            if event_str == "fill" and (side == "buy" or local_order["side"] == "buy"):
                if self.trade_manager is not None:
                    existing_trade = self.db.connection.execute(
                        "SELECT id FROM trades WHERE entry_order_id = ?", (order_id,)
                    ).fetchone()
                    if not existing_trade:
                        self.trade_manager.record_entry_fill(
                            order_id=order_id,
                            fill_price=price if price is not None else 0.0,
                            qty=qty if qty is not None else 0.0,
                            ts=ts_str,
                            ticker=symbol or local_order["ticker"],
                        )
                return

        # 3. Check for exit fill (TP / SL / sell) closing an open trade
        if event_str == "fill" and (side == "sell" or explicit_exit_reason is not None):
            local_sell = local_order is not None and local_order["side"] == "sell"
            if local_sell and self.db.connection.execute(
                "SELECT 1 FROM order_events WHERE order_id = ? AND event = 'exit_recorded'",
                (int(local_order["id"]),),
            ).fetchone():
                return  # manual close already recorded at submission time
            ticker_to_find = symbol or (local_order["ticker"] if local_order else "")
            if ticker_to_find and self.trade_manager is not None:
                open_trade = self.db.connection.execute(
                    "SELECT * FROM trades WHERE ticker = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1",
                    (ticker_to_find.upper(),),
                ).fetchone()
                if open_trade:
                    trade_events = (
                        json.loads(open_trade["events_json"]) if open_trade["events_json"] else []
                    )
                    if any(e.get("ts") == ts_str for e in trade_events):
                        return

                    reason = "tp"
                    if local_sell:
                        reason = "pm_sell"
                        remaining = float(open_trade["qty"]) - float(
                            open_trade["closed_qty"] or 0.0
                        )
                        if qty is not None and 0 < float(qty) < remaining - 1e-9:
                            self.trade_manager.record_partial_exit(
                                int(open_trade["id"]),
                                qty,
                                price if price is not None else 0.0,
                                ts=ts_str,
                            )
                            return
                    elif explicit_exit_reason in ("tp", "sl", "pm_sell", "expired"):
                        reason = explicit_exit_reason
                    elif order_type in ("stop", "stop_limit"):
                        reason = "sl"
                    elif price is not None and float(price) <= float(open_trade["entry_price"]):
                        reason = "sl"
                    else:
                        reason = "tp"

                    self.trade_manager.record_exit_fill(
                        trade_id=int(open_trade["id"]),
                        exit_price=price if price is not None else 0.0,
                        exit_reason=reason,
                        ts=ts_str,
                        ticker=ticker_to_find.upper(),
                    )

    def sync_broker_orders(self) -> list[int]:
        """Align local orders still marked submitted with the broker's current state.

        Returns the ids of orders whose status changed.
        """
        rows = self.db.connection.execute(
            "SELECT id, status, broker_order_id, client_order_id, ticker, side FROM orders "
            "WHERE status IN ('submitted', 'submitting')"
        ).fetchall()
        changed: list[int] = []
        for row in rows:
            try:
                broker_order = (
                    self.broker.get_order(row["broker_order_id"])
                    if row["broker_order_id"]
                    else self.broker.find_by_client_id(row["client_order_id"])
                )
            except Exception as exc:
                logger.warning("Order sync failed for %s: %s", row["client_order_id"], exc)
                continue
            if broker_order is None:
                continue
            if not row["broker_order_id"]:
                broker_id = getattr(broker_order, "broker_order_id", None) or getattr(broker_order, "id", None)
                if not broker_id:
                    continue
                with self.db.transaction():
                    self.db.update_order_status(row["id"], status=row["status"], broker_order_id=str(broker_id))
                row = self.db.connection.execute(
                    "SELECT id, status, broker_order_id, client_order_id, ticker, side FROM orders WHERE id = ?",
                    (row["id"],),
                ).fetchone()
            raw = getattr(broker_order, "status", None)
            raw = str(getattr(raw, "value", raw)).split(".")[-1].lower()
            new_status = self._BROKER_STATUS_MAP.get(raw)
            if new_status is None:
                continue

            fill_price = (
                getattr(broker_order, "average_fill_price", None)
                or getattr(broker_order, "filled_avg_price", None)
                or getattr(broker_order, "price", None)
                or getattr(broker_order, "limit_price", None)
            )
            fill_qty = (
                getattr(broker_order, "filled_quantity", None)
                or getattr(broker_order, "filled_qty", None)
                or getattr(broker_order, "quantity", None)
                or getattr(broker_order, "qty", None)
            )
            fill_ts = (
                getattr(broker_order, "filled_at", None)
                or getattr(broker_order, "updated_at", None)
                or utc_now_iso()
            )

            if raw in ("fill", "filled"):
                if new_status != row["status"]:
                    changed.append(int(row["id"]))
                self.db.insert_order_event(
                    row["id"],
                    "reconciled",
                    {"broker_order_id": row["broker_order_id"], "broker_status": raw},
                )
                update = {
                    "event": "fill",
                    "price": float(fill_price) if fill_price is not None else 0.0,
                    "qty": float(fill_qty) if fill_qty is not None else 0.0,
                    "timestamp": str(fill_ts),
                    "order": {
                        "id": row["broker_order_id"],
                        "broker_order_id": row["broker_order_id"],
                        "client_order_id": row["client_order_id"],
                        "symbol": row["ticker"],
                        "side": row["side"],
                        "status": "filled",
                        "type": "limit",
                    },
                }
                self.apply_broker_update(update)
            elif new_status != row["status"]:
                changed.append(int(row["id"]))
                self.db.insert_order_event(
                    row["id"],
                    "reconciled",
                    {"broker_order_id": row["broker_order_id"], "broker_status": raw},
                )
                update = {
                    "event": new_status,
                    "price": float(fill_price) if fill_price is not None else 0.0,
                    "qty": float(fill_qty) if fill_qty is not None else 0.0,
                    "timestamp": str(fill_ts),
                    "order": {
                        "id": row["broker_order_id"],
                        "broker_order_id": row["broker_order_id"],
                        "client_order_id": row["client_order_id"],
                        "symbol": row["ticker"],
                        "side": row["side"],
                        "status": new_status,
                    },
                }
                self.apply_broker_update(update)

        # 2. Check open trades: if a trade is open in DB, but no position exists at broker, close trade!
        reader = (
            self.broker_reader
            or getattr(self.broker, "broker_reader", None)
            or (self.broker if hasattr(self.broker, "get_positions") else None)
        )
        if reader is not None and self.trade_manager is not None:
            try:
                positions = reader.get_positions()
            except Exception as exc:
                logger.warning("Error reading broker positions during sync: %s", exc)
                return changed

            if positions is None:
                logger.warning("Broker reader returned None for positions; skipping trade reconciliation")
                return changed

            pos_symbols: set[str] = set()
            for p in positions:
                if isinstance(p, dict):
                    sym = str(p.get("symbol", "")).upper()
                    qty_raw = p.get("qty") if p.get("qty") is not None else p.get("quantity", 0)
                else:
                    sym = str(getattr(p, "symbol", "")).upper()
                    qty_raw = getattr(p, "qty", None)
                    if qty_raw is None:
                        qty_raw = getattr(p, "quantity", 0)
                try:
                    qty_val = float(qty_raw or 0)
                except (ValueError, TypeError):
                    qty_val = 0.0
                if sym and qty_val > 0:
                    pos_symbols.add(sym)

            open_trades = self.db.connection.execute(
                "SELECT * FROM trades WHERE closed_ts IS NULL"
            ).fetchall()
            for trade in open_trades:
                ticker = str(trade["ticker"]).upper()
                if ticker not in pos_symbols:
                    # Position was closed offline! Reconstruct real exit fill or mark reconciled_unknown
                    exit_fill_price, exit_reason, exit_ts = self._find_exit_fill_for_trade(trade)
                    self.trade_manager.record_exit_fill(
                        trade_id=int(trade["id"]),
                        exit_price=exit_fill_price,
                        exit_reason=exit_reason,
                        ts=exit_ts or utc_now_iso(),
                        ticker=ticker,
                    )

        return changed

    def _find_exit_fill_for_trade(self, trade: Any) -> tuple[float | None, str, str | None]:
        """Try to reconstruct real exit fill from broker orders (legs / closed orders).

        Returns (exit_price, exit_reason, exit_ts).
        If not reconstructable, returns (None, 'reconciled_unknown', None).
        """
        entry_order = self.db.get_order(trade["entry_order_id"])
        parent_id = entry_order["broker_order_id"] if entry_order else None
        if parent_id:
            try:
                parent = self.broker.get_order(parent_id)
                for leg in getattr(parent, "legs", None) or ():
                    status = getattr(leg, "status", None)
                    if getattr(status, "value", status) not in ("fill", "filled"):
                        continue
                    price = getattr(leg, "filled_avg_price", None) or getattr(leg, "average_fill_price", None)
                    if price is None:
                        continue
                    order_type = getattr(leg, "order_type", None) or getattr(leg, "type", None)
                    order_type = getattr(order_type, "value", order_type)
                    if order_type not in ("limit", "stop", "stop_limit"):
                        continue
                    filled_at = getattr(leg, "filled_at", None)
                    return float(price), "tp" if order_type == "limit" else "sl", str(filled_at) if filled_at else None
            except Exception as exc:
                logger.debug("Error checking parent order legs for trade %s: %s", trade["id"], exc)
        return None, "reconciled_unknown", None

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
                draft = _draft_from_dict(parse_draft_json(order["draft_json"]))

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
                draft = _draft_from_dict(parse_draft_json(row["draft_json"]))
                outcome = self._submit_order_locked(order_id, ticker, draft, cid, side)
                outcomes.append(outcome)
            return outcomes

    def halt(self, cancel_open: bool = True) -> None:
        """Emergency stop: halts system and optionally cancels open orders."""
        with self._lock:
            self.halt.halt(cancel_open=cancel_open)

    def resume(self) -> None:
        """Resume trading after halt."""
        with self._lock:
            self.halt.resume()
