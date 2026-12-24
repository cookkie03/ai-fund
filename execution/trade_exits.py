"""Closing trades: exit fills, partial exits, exit-level changes and trailing-stop updates on price ticks."""

from __future__ import annotations

import json
import logging
from decimal import Decimal
from typing import Any, Literal

from execution.trailing import (
    TrailingResult,
    TrailingState,
    next_trailing_stop,
)
from storage.office_db import utc_now_iso

ExitReason = Literal["tp", "sl", "pm_sell", "expired", "reconciled_unknown"]


logger = logging.getLogger(__name__)


class TradeExitsMixin:
    """Closing trades: exit fills, partial exits, exit-level changes and trailing-stop updates on price ticks."""

    def record_exit_fill(
        self,
        trade_id: int | None = None,
        exit_price: Decimal | float | int | str | None = None,
        exit_reason: ExitReason = "tp",
        ts: str | None = None,
        ticker: str | None = None,
        closed_ts: str | None = None,
    ) -> None:
        """Record exit fill for an open Trade, closing it with specified exit reason."""
        if exit_reason not in ("tp", "sl", "pm_sell", "expired", "reconciled_unknown"):
            raise ValueError(f"Invalid exit reason: {exit_reason}")

        tid = trade_id
        if tid is None and ticker:
            tid = self._trade_ids.get(ticker.upper())
            if tid is None:
                row = self.db.connection.execute(
                    "SELECT id FROM trades WHERE ticker = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1",
                    (ticker.upper(),),
                ).fetchone()
                if row:
                    tid = int(row["id"])

        if tid is None:
            raise ValueError("trade_id or active ticker is required")

        trade = self.db.get_trade(tid)
        if not trade:
            raise KeyError(f"Trade {trade_id} not found")

        now_ts = ts or utc_now_iso()
        price_dec = Decimal(str(exit_price)) if exit_price is not None else None
        price_val = float(price_dec) if price_dec is not None else None

        events: list[dict[str, Any]] = (
            json.loads(trade["events_json"]) if trade["events_json"] else []
        )
        events.append(
            {
                "ts": now_ts,
                "event": f"exit_{exit_reason}",
                "price": price_val,
                "reason": exit_reason,
            }
        )

        qty_total = float(trade["qty"])
        already_closed = float(trade.get("closed_qty") or 0.0)
        pnl_total = float(trade.get("realized_pnl") or 0.0)
        if price_val is not None:
            pnl_total += (price_val - float(trade["entry_price"])) * max(
                qty_total - already_closed, 0.0
            )
        self.db.close_trade(
            trade_id=tid,
            exit_price=price_val,
            exit_reason=exit_reason,
            closed_ts=now_ts,
            events=events,
            realized_pnl=pnl_total if price_val is not None else None,
            closed_qty=qty_total,
        )

        ticker = trade["ticker"]
        self._trailing_states.pop(ticker, None)
        self._untrailed.discard(ticker)
        self._trade_ids.pop(ticker, None)
        self._trade_orders.pop(ticker, None)

        inbox_msg = (
            f"Trade {tid} on {ticker} closed for reconciliation: broker position missing but fill not reconstructable"
            if price_val is None
            else f"Trade {tid} on {ticker} closed at the broker at {price_dec:.2f}"
            if exit_reason == "reconciled_unknown"
            else f"Trade {tid} on {ticker} closed via {exit_reason} at {price_dec}"
        )
        self.db.add_inbox(
            "order_executed",
            inbox_msg,
            ts=now_ts,
        )

        if self.event_log is not None:
            self.event_log.append(
                type="trade.closed",
                subject=f"trade:{tid}",
                payload={
                    "trade_id": tid,
                    "ticker": ticker,
                    "exit_price": price_val,
                    "exit_reason": exit_reason,
                    "closed_ts": now_ts,
                },
                actor="trade_manager",
            )
            self._emit_position_changed(ticker, tid, "closed", exit_reason=exit_reason)
            self._emit_portfolio_updated("trade.closed", ticker)
        self._queue_review(tid, ticker, now_ts)

    def _queue_review(self, trade_id: int, ticker: str, now_ts: str) -> None:
        """Ask the ticker agent for a review and wake the scheduler."""
        task_id = self.db.queue_trade_review(trade_id, ticker, now_ts)
        if task_id is not None and self.event_log is not None:
            payload = {"task_id": task_id, "ticker": ticker, "source": "trade_review"}
            self.event_log.append("task.enqueued", f"task:{task_id}", payload, "trade_manager")

    def record_partial_exit(
        self,
        trade_id: int,
        qty: Decimal | float | int | str,
        price: Decimal | float | int | str,
        ts: str | None = None,
        reason: str = "pm_sell",
    ) -> None:
        """Partial close: reduces the open quantity and accrues realized PnL."""
        trade = self.db.get_trade(trade_id)
        if not trade or trade["closed_ts"] is not None:
            raise KeyError(f"Open trade {trade_id} not found")
        q = float(Decimal(str(qty)))
        px = float(Decimal(str(price)))
        remaining = float(trade["qty"]) - float(trade.get("closed_qty") or 0.0)
        if q <= 0 or q > remaining + 1e-9:
            raise ValueError(f"Invalid partial quantity {q}: remaining {remaining}")
        now_ts = ts or utc_now_iso()
        events = json.loads(trade["events_json"]) if trade["events_json"] else []
        events.append({"ts": now_ts, "event": "partial_exit", "price": px, "qty": q,
                       "reason": reason})
        self.db.add_trade_partial_close(
            trade_id, qty=q, pnl=(px - float(trade["entry_price"])) * q, events=events
        )
        ticker = trade["ticker"]
        self.db.add_inbox(
            "order_executed", f"Trade {trade_id} on {ticker} reduced by {q} @ {px}", ts=now_ts
        )
        self._emit("trade.reduced", f"trade:{trade_id}",
                   {"trade_id": trade_id, "ticker": ticker, "qty": q, "price": px, "ts": now_ts})
        self._emit_position_changed(ticker, trade_id, "reduced", qty_closed=q, price=px)
        self._emit_portfolio_updated("trade.reduced", ticker)

    def set_exit_levels(
        self,
        ticker: str,
        stop: Decimal | None = None,
        target: Decimal | None = None,
        reason: str = "manual",
        actor: str = "trade_manager",
    ) -> dict[str, Any]:
        """Updates stop/target of the open protective order, of the trade and of the trailing state."""
        sym = ticker.upper()
        trade = self.get_open_trade(sym)
        if trade is None:
            raise KeyError(f"No open trade for {sym}")
        tid = int(trade["id"])
        order = self.db.get_order(int(trade["entry_order_id"]))
        broker_id = order.get("broker_order_id") if order else None
        if broker_id:
            if stop is not None:
                self.broker.modify_stop(broker_id, stop)
            if target is not None:
                self.broker.modify_take_profit(broker_id, target)
        if order is not None:
            self.db.insert_order_event(
                int(order["id"]),
                "modify_exit",
                {"new_stop": str(stop) if stop is not None else None,
                 "new_target": str(target) if target is not None else None,
                 "reason": reason},
            )
        events = json.loads(trade["events_json"]) if trade["events_json"] else []
        events.append({"ts": utc_now_iso(), "event": "exit_levels_updated", "actor": actor,
                       "new_stop": float(stop) if stop is not None else None,
                       "new_target": float(target) if target is not None else None})
        self.db.update_trade_levels(
            tid,
            stop_price=float(stop) if stop is not None else None,
            target_price=float(target) if target is not None else None,
            events=events,
        )
        state = self._trailing_states.get(sym)
        if state is not None and stop is not None:
            from dataclasses import replace

            self._trailing_states[sym] = replace(state, stop=stop)
        self._emit_position_changed(sym, tid, "exit_levels")
        updated = self.db.get_trade(tid) or {}
        return {"trade_id": tid, "stop_price": updated.get("stop_price"),
                "target_price": updated.get("target_price")}

    def on_price(
        self,
        ticker: str,
        price: Decimal | float | int | str,
        atr_at_entry: Decimal | float | int | str | None = None,
    ) -> TrailingResult | None:
        """Process incoming price observation for a ticker and update trailing stop
        deterministically.

        When the stop changes, calls broker.modify_stop and records a trailing event.
        No LLM involved.
        """
        sym = ticker.upper()
        state = self._trailing_states.get(sym)
        if state is None:
            # Check if there is an open trade in DB
            self._load_open_trades()
            state = self._trailing_states.get(sym)
            if state is None:
                return None

        if sym in self._untrailed:
            return None

        price_dec = Decimal(str(price))
        res = next_trailing_stop(state, price_dec, atr_at_entry=atr_at_entry)
        if not res.stop_changed:
            self._trailing_states[sym] = res.state
            return res

        trade_id = self._trade_ids.get(sym)
        order_id = self._trade_orders.get(sym)
        order = self.db.get_order(order_id) if order_id is not None else None
        broker_order_id = order.get("broker_order_id") if order else None
        if not broker_order_id:
            logger.warning("No broker order for the trade on %s: stop not trailed", sym)
            return None

        # The broker first: the recorded stop changes only once the broker holds it.
        try:
            self.broker.modify_stop(broker_order_id, res.state.stop)
        except Exception as exc:
            logger.warning("Trailing stop of %s to %s failed at the broker: %s", sym, res.state.stop, exc)
            self._record_stop_failure(order_id, trade_id, sym, res.state.stop, price_dec, str(exc))
            return None

        self._trailing_states[sym] = res.state
        self.db.insert_order_event(
            order_id, "modify_stop", {"new_stop": str(res.state.stop), "price": str(price_dec)}
        )
        if trade_id is not None:
            trade = self.db.get_trade(trade_id)
            if trade:
                events = json.loads(trade["events_json"]) if trade["events_json"] else []
                events.append(
                    {
                        "ts": utc_now_iso(),
                        "event": "trailing_stop_updated",
                        "price": float(price_dec),
                        "new_stop": float(res.state.stop),
                        "active": res.state.active,
                    }
                )
                self.db.connection.execute(
                    "UPDATE trades SET events_json = ?, stop_price = ? WHERE id = ?",
                    (json.dumps(events), float(res.state.stop), trade_id),
                )
                self._emit_position_changed(sym, trade_id, "trailing_stop")
        return res

    def _record_stop_failure(
        self, order_id: int, trade_id: int | None, ticker: str, stop: Decimal, price: Decimal, error: str
    ) -> None:
        """Record a stop the broker did not move, without repeating it at every sync; tell the user if it goes on."""
        failures = self.db.connection.execute(
            "SELECT event, detail_json FROM order_events WHERE order_id = ? "
            "AND event IN ('modify_stop_failed', 'modify_stop_reported') "
            "AND id > (SELECT COALESCE(MAX(id), 0) FROM order_events WHERE order_id = ? AND event = 'modify_stop') "
            "ORDER BY id",
            (order_id, order_id),
        ).fetchall()
        details = [json.loads(row["detail_json"]) for row in failures if row["event"] == "modify_stop_failed"]
        if not details or (details[-1]["new_stop"], details[-1]["error"]) != (str(stop), error):
            self.db.insert_order_event(
                order_id, "modify_stop_failed", {"new_stop": str(stop), "price": str(price), "error": error}
            )
        # The first failure is only a delay: the next sync tries again.
        if details and not any(row["event"] == "modify_stop_reported" for row in failures):
            trade = self.db.get_trade(trade_id) if trade_id is not None else None
            current = trade["stop_price"] if trade else "unknown"
            with self.db.transaction():
                self.db.insert_order_event(order_id, "modify_stop_reported", {"new_stop": str(stop)})
                self.db.add_inbox(
                    "stop_not_moved",
                    f"The stop of {ticker} should rise to {stop}, but the broker keeps refusing or not answering: "
                    f"it stays at {current}. The engine keeps trying. Last error: {error}",
                )

    def get_trailing_state(self, ticker: str) -> TrailingState | None:
        """Get active trailing state for a ticker."""
        return self._trailing_states.get(ticker.upper())
