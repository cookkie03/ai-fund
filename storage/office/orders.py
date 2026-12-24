"""Orders, their broker events and the trades they open."""

from __future__ import annotations

import json
from typing import Any

from storage.timestamps import utc_now_iso


class OrdersMixin:
    """Orders, their broker events and the trades they open."""

    def insert_order(
        self,
        ticker: str,
        side: str,
        draft: dict | str,
        draft_hash: str,
        approval_status: str,
        client_order_id: str,
        status: str,
        broker_order_id: str | None = None,
        created_ts: str | None = None,
        proposal_id: int | None = None,
    ) -> int:
        """Store a new order. `proposal_id` is the proposal it comes from, None for orders made by hand."""
        if approval_status not in ("auto", "pending", "approved", "rejected", "expired"):
            raise ValueError(f"Invalid approval status: {approval_status}")
        created_ts = created_ts or utc_now_iso()
        draft_json = draft if isinstance(draft, str) else json.dumps(draft)
        cursor = self._connection.execute(
            """
            INSERT INTO orders (
                ticker, side, draft_json, draft_hash, approval_status,
                client_order_id, broker_order_id, status, created_ts, proposal_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                ticker,
                side,
                draft_json,
                draft_hash,
                approval_status,
                client_order_id,
                broker_order_id,
                status,
                created_ts,
                proposal_id,
            ),
        )
        return int(cursor.lastrowid)

    def get_order(self, order_id: int) -> dict | None:
        row = self._connection.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
        return dict(row) if row else None

    def get_order_by_client_id(self, client_order_id: str) -> dict | None:
        row = self._connection.execute(
            "SELECT * FROM orders WHERE client_order_id = ?", (client_order_id,)
        ).fetchone()
        return dict(row) if row else None

    def update_order_status(
        self,
        order_id: int,
        status: str,
        broker_order_id: str | None = None,
        approval_status: str | None = None,
    ) -> None:
        updates = ["status = ?"]
        params: list[Any] = [status]
        if broker_order_id is not None:
            updates.append("broker_order_id = ?")
            params.append(broker_order_id)
        if approval_status is not None:
            if approval_status not in ("auto", "pending", "approved", "rejected", "expired"):
                raise ValueError(f"Invalid approval status: {approval_status}")
            updates.append("approval_status = ?")
            params.append(approval_status)
        params.append(order_id)
        self._connection.execute(
            f"UPDATE orders SET {', '.join(updates)} WHERE id = ?",
            params,
        )

    def insert_order_event(
        self, order_id: int, event: str, detail: dict | str = "{}", ts: str | None = None
    ) -> int:
        ts = ts or utc_now_iso()
        detail_json = detail if isinstance(detail, str) else json.dumps(detail)
        cursor = self._connection.execute(
            """
            INSERT INTO order_events (order_id, ts, event, detail_json)
            VALUES (?, ?, ?, ?)
            """,
            (order_id, ts, event, detail_json),
        )
        return int(cursor.lastrowid)

    def list_order_events(self, order_id: int) -> list[dict]:
        rows = self._connection.execute(
            "SELECT * FROM order_events WHERE order_id = ? ORDER BY ts ASC, id ASC",
            (order_id,),
        ).fetchall()
        return [dict(r) for r in rows]

    def insert_trade(
        self,
        ticker: str,
        entry_order_id: int,
        entry_price: float,
        qty: float,
        opened_ts: str | None = None,
        closed_ts: str | None = None,
        exit_reason: str | None = None,
        exit_price: float | None = None,
        events: list | str = "[]",
        stop_price: float | None = None,
        target_price: float | None = None,
        initial_stop: float | None = None,
        proposed_by: str | None = None,
    ) -> int:
        if exit_reason is not None and exit_reason not in ("tp", "sl", "pm_sell", "expired"):
            raise ValueError(f"Invalid exit reason: {exit_reason}")
        opened_ts = opened_ts or utc_now_iso()
        events_json = events if isinstance(events, str) else json.dumps(events)
        cursor = self._connection.execute(
            """
            INSERT INTO trades (
                ticker, entry_order_id, opened_ts, closed_ts, exit_reason,
                entry_price, exit_price, qty, events_json,
                stop_price, target_price, initial_stop, proposed_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                ticker,
                entry_order_id,
                opened_ts,
                closed_ts,
                exit_reason,
                entry_price,
                exit_price,
                qty,
                events_json,
                stop_price,
                target_price,
                initial_stop if initial_stop is not None else stop_price,
                proposed_by,
            ),
        )
        return int(cursor.lastrowid)

    def update_trade_levels(
        self,
        trade_id: int,
        stop_price: float | None = None,
        target_price: float | None = None,
        events: list | str | None = None,
    ) -> None:
        """Updates current stop/target (None = unchanged) and optionally the events."""
        sets: list[str] = []
        params: list[Any] = []
        if stop_price is not None:
            sets.append("stop_price = ?")
            params.append(stop_price)
        if target_price is not None:
            sets.append("target_price = ?")
            params.append(target_price)
        if events is not None:
            sets.append("events_json = ?")
            params.append(events if isinstance(events, str) else json.dumps(events))
        if not sets:
            return
        params.append(trade_id)
        self._connection.execute(f"UPDATE trades SET {', '.join(sets)} WHERE id = ?", params)

    def correct_trade_quantity(self, trade_id: int, qty: float, entry_price: float, events: list) -> None:
        """Replace the shares bought and their average price with those of the broker's order."""
        self._connection.execute(
            "UPDATE trades SET qty = ?, entry_price = ?, events_json = ? WHERE id = ?",
            (qty, entry_price, json.dumps(events), trade_id),
        )

    def set_exit_price(self, trade_id: int, exit_price: float, realized_pnl: float) -> None:
        """Give a closed trade the price found later at the broker."""
        self._connection.execute(
            "UPDATE trades SET exit_price = ?, realized_pnl = ?, closed_qty = qty WHERE id = ?",
            (exit_price, realized_pnl, trade_id),
        )

    def add_trade_partial_close(
        self, trade_id: int, qty: float, pnl: float, events: list | str | None = None
    ) -> None:
        """Records a partial close: cumulative closed quantity and realized PnL."""
        events_json = (
            None if events is None else (events if isinstance(events, str) else json.dumps(events))
        )
        self._connection.execute(
            """
            UPDATE trades
            SET closed_qty = closed_qty + ?,
                realized_pnl = COALESCE(realized_pnl, 0) + ?,
                events_json = COALESCE(?, events_json)
            WHERE id = ?
            """,
            (qty, pnl, events_json, trade_id),
        )

    def open_trade_tickers(self) -> set[str]:
        """Upper-case tickers with at least one open trade."""
        rows = self.connection.execute(
            "SELECT DISTINCT UPPER(ticker) FROM trades WHERE closed_ts IS NULL"
        ).fetchall()
        return {str(r[0]) for r in rows if r[0]}

    def get_trade(self, trade_id: int) -> dict | None:
        row = self._connection.execute("SELECT * FROM trades WHERE id = ?", (trade_id,)).fetchone()
        return dict(row) if row else None

    def close_trade(
        self,
        trade_id: int,
        exit_price: float | None = None,
        exit_reason: str = "tp",
        closed_ts: str | None = None,
        events: list | str | None = None,
        realized_pnl: float | None = None,
        closed_qty: float | None = None,
    ) -> None:
        if exit_reason not in ("tp", "sl", "pm_sell", "expired", "reconciled_unknown"):
            raise ValueError(f"Invalid exit reason: {exit_reason}")
        closed_ts = closed_ts or utc_now_iso()
        if realized_pnl is not None or closed_qty is not None:
            self._connection.execute(
                """
                UPDATE trades
                SET realized_pnl = COALESCE(?, realized_pnl), closed_qty = COALESCE(?, closed_qty)
                WHERE id = ?
                """,
                (realized_pnl, closed_qty, trade_id),
            )
        if events is not None:
            events_json = events if isinstance(events, str) else json.dumps(events)
            self._connection.execute(
                """
                UPDATE trades
                SET exit_price = ?, exit_reason = ?, closed_ts = ?, events_json = ?
                WHERE id = ?
                """,
                (exit_price, exit_reason, closed_ts, events_json, trade_id),
            )
        else:
            self._connection.execute(
                """
                UPDATE trades
                SET exit_price = ?, exit_reason = ?, closed_ts = ?
                WHERE id = ?
                """,
                (exit_price, exit_reason, closed_ts, trade_id),
            )
