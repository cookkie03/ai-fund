"""Applying broker order updates and reconciling local orders and trades with the broker."""

from __future__ import annotations

import json
import logging
from typing import Any

from storage.office_db import utc_now_iso

logger = logging.getLogger(__name__)


class BrokerSyncMixin:
    """Applying broker order updates and reconciling local orders and trades with the broker."""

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
        # A fill event describes only the last piece; the order carries its average price and total.
        if event_str == "fill":
            price = _get_val("filled_avg_price") or price

        qty = getattr(update, "qty", None)
        if qty is None and isinstance(update, dict):
            qty = update.get("qty")
        if qty is None:
            qty = _get_val("filled_qty") or _get_val("quantity") or _get_val("qty")
        if event_str == "fill":
            qty = _get_val("filled_qty") or qty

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
            # A late "accepted" or "new" event must not reopen an order that is already finished.
            finished = ("filled", "cancelled", "superseded", "expired")
            if new_status == "submitted" and local_order["status"] in finished:
                new_status = local_order["status"]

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
                    elif order_type != "limit" and price is not None and float(price) <= float(
                        open_trade["entry_price"]
                    ):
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
            "WHERE status IN ('submitted', 'submitting') "
            # PM sells stored before #138 carry the id of the entry bracket: its status is not theirs.
            "AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = orders.id "
            "AND e.event = 'tp_modified_for_sell' "
            "AND json_extract(e.detail_json, '$.target_broker_order_id') = orders.broker_order_id)"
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
            if raw == "replaced" and row["side"] == "sell":
                # The take profit was moved again, by the user or at the broker: this sell is over.
                with self.db.transaction():
                    self.db.update_order_status(row["id"], status="superseded")
                    self.db.insert_order_event(row["id"], "superseded", {"reason": "Take profit moved again"})
                changed.append(int(row["id"]))
                continue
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

        self._finish_sells_of_closed_trades()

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
