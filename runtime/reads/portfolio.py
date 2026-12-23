"""Portfolio, risk limits, orders, trades and broker orders as the cockpit reads them."""

from __future__ import annotations

import json
import logging
import sqlite3
from typing import TYPE_CHECKING, Any

from analysis.trade_results import trade_pnl, trade_r_multiple
from execution.order_draft import parse_draft_json
from execution.risk_limits import (
    BOUNDS,
    RULE_METADATA,
    THRESHOLD_META,
    ConnRiskLimitsReader,
    RiskLimitsStore,
    bounds_payload,
    defaults_from_settings,
    enabled_from,
)
from runtime import performance, portfolio
from runtime.reads.dtos import (
    OrderDTO,
    OrderEventDTO,
    PortfolioSnapshotDTO,
    TradeDTO,
    _draft_float,
)

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


class PortfolioReads:
    """Portfolio, risk limits, orders, trades and broker orders as the cockpit reads them."""

    def risk_limits(self) -> dict[str, Any]:
        def run(conn: sqlite3.Connection) -> dict[str, Any]:
            active = self._limits_store(conn).active()
            return {
                "version": active.version,
                "updated_ts": active.updated_ts,
                "updated_by": active.updated_by,
                "limits": active.limits,
                "bounds": bounds_payload(),
                "usage": portfolio.limits_usage(conn, self._now(), active.limits),
            }

        return self._with_conn(run)

    def risk_limits_history(self, limit: int = 50) -> list[dict[str, Any]]:
        return self._with_conn(lambda conn: self._limits_store(conn).history(limit))

    def risk_gate_rules(self) -> dict[str, Any]:
        """Rule-based: enabled flag, thresholds with bounds, lock state."""

        def run(conn: sqlite3.Connection) -> dict[str, Any]:
            office = getattr(self._runtime, "office", None)
            if office is None:
                from config.office_settings import OfficeSettings

                settings_limits = OfficeSettings().limits
            else:
                settings_limits = office.settings.limits
            store = RiskLimitsStore(
                ConnRiskLimitsReader(conn), defaults_from_settings(settings_limits)  # type: ignore[arg-type]
            )
            active = store.active()
            enabled = enabled_from(active.limits)
            rules: list[dict[str, Any]] = []
            for key, meta in RULE_METADATA.items():
                thresholds = []
                for tname in meta["thresholds"]:
                    lo, hi = BOUNDS[tname]
                    thresholds.append(
                        {
                            "key": tname,
                            "value": active.limits[tname],
                            "min": lo,
                            "max": hi,
                            "step": THRESHOLD_META[tname]["step"],
                            "unit": THRESHOLD_META[tname]["unit"],
                        }
                    )
                rules.append(
                    {
                        "key": key,
                        "label": meta["label"],
                        "description": meta["description"],
                        # system_halt has no flag (not in RULE_FIELDS): missing flag = enabled.
                        "enabled": bool(enabled.get(key, True)),
                        "locked": bool(meta.get("locked", False)),
                        "thresholds": thresholds,
                    }
                )
            return {"rules": rules, "version": active.version}

        return self._with_conn(run)

    def portfolio_summary(self) -> dict[str, Any]:
        def run(conn: sqlite3.Connection) -> dict[str, Any]:
            limits = self._limits_store(conn).active().limits
            return portfolio.portfolio_summary(conn, self._now(), limits)

        return self._with_conn(run)

    def positions(self) -> list[dict[str, Any]]:
        return self._with_conn(lambda conn: portfolio.open_positions(conn, self._now()))

    def allocation(self) -> dict[str, Any]:
        def run(conn: sqlite3.Connection) -> dict[str, Any]:
            limits = self._limits_store(conn).active().limits
            return portfolio.allocation(conn, self._now(), limits)

        return self._with_conn(run)

    def performance(self, period: str = "1M", benchmark: str | None = "SPY") -> dict[str, Any]:
        return self._with_conn(
            lambda conn: performance.performance(conn, self._now(), period, benchmark)
        )

    def attribution(self, period: str = "1M") -> dict[str, Any]:
        return self._with_conn(lambda conn: performance.attribution(conn, self._now(), period))

    def portfolio(self) -> PortfolioSnapshotDTO | None:
        conn = self._get_connection()
        try:
            row = conn.execute(
                "SELECT ts, equity, cash, positions_json FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1"
            ).fetchone()
            if not row:
                return None
            return PortfolioSnapshotDTO(
                ts=str(row["ts"]),
                equity=float(row["equity"]),
                cash=float(row["cash"]),
                positions=json.loads(row["positions_json"]),
            )
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def equity_history(
        self, from_ts: str | None = None, to_ts: str | None = None
    ) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            sql = "SELECT ts, equity, cash FROM portfolio_snapshots WHERE 1=1"
            params: list[Any] = []
            if from_ts:
                sql += " AND ts >= ?"
                params.append(from_ts)
            if to_ts:
                sql += " AND ts <= ?"
                params.append(to_ts)
            sql += " ORDER BY ts ASC"
            return performance.equity_history_with_drawdown(
                [dict(r) for r in conn.execute(sql, params).fetchall()]
            )
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def orders(
        self, status: str | None = None, limit: int = 50, ticker: str | None = None
    ) -> list[OrderDTO]:
        conn = self._get_connection()
        try:
            query = "SELECT * FROM orders WHERE 1=1"
            params: list[Any] = []
            if status:
                query += " AND (status = ? OR approval_status = ?)"
                params.extend([status, status])
            if ticker:
                query += " AND ticker = ?"
                params.append(ticker.upper().strip())
            query += " ORDER BY id DESC LIMIT ?"
            params.append(limit)

            rows = conn.execute(query, params).fetchall()
            orders = []
            for r in rows:
                draft_data = {}
                if r["draft_json"]:
                    try:
                        draft_data = parse_draft_json(r["draft_json"])
                    except (ValueError, TypeError) as err:
                        logger.warning("Order draft unreadable: %s", err)
                orders.append(
                    OrderDTO(
                        id=int(r["id"]),
                        ticker=str(r["ticker"]),
                        side=str(r["side"]),
                        qty=float(draft_data.get("qty") or draft_data.get("quantity") or 0.0),
                        order_type=str(draft_data.get("order_type") or "bracket"),
                        limit_price=_draft_float(draft_data, "limit_price", "entry"),
                        stop_loss=_draft_float(draft_data, "stop_loss", "stop"),
                        take_profit=float(draft_data["take_profit"])
                        if draft_data.get("take_profit") is not None
                        else None,
                        client_order_id=str(r["client_order_id"]),
                        broker_order_id=r["broker_order_id"],
                        proposal_id=r["proposal_id"],
                        status=str(r["status"]),
                        approval_status=str(r["approval_status"]),
                        draft_hash=r["draft_hash"],
                        draft_json=draft_data,
                        created_ts=str(r["created_ts"]),
                    )
                )
            return orders
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def order(self, order_id: int) -> OrderDTO | None:
        conn = self._get_connection()
        try:
            row = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
            if not row:
                return None
            event_rows = conn.execute(
                "SELECT * FROM order_events WHERE order_id = ? ORDER BY id ASC", (order_id,)
            ).fetchall()
            events = [
                OrderEventDTO(
                    id=int(er["id"]),
                    order_id=int(er["order_id"]),
                    ts=str(er["ts"]),
                    event=str(er["event"]),
                    detail=json.loads(er["detail_json"]) if er["detail_json"] else {},
                )
                for er in event_rows
            ]

            draft_data = {}
            if row["draft_json"]:
                try:
                    draft_data = parse_draft_json(row["draft_json"])
                except (ValueError, TypeError) as err:
                    logger.warning("Order draft unreadable: %s", err)

            return OrderDTO(
                id=int(row["id"]),
                ticker=str(row["ticker"]),
                side=str(row["side"]),
                qty=float(draft_data.get("qty") or draft_data.get("quantity") or 0.0),
                order_type=str(draft_data.get("order_type") or "bracket"),
                limit_price=_draft_float(draft_data, "limit_price", "entry"),
                stop_loss=_draft_float(draft_data, "stop_loss", "stop"),
                take_profit=float(draft_data["take_profit"])
                if draft_data.get("take_profit") is not None
                else None,
                client_order_id=str(row["client_order_id"]),
                broker_order_id=row["broker_order_id"],
                proposal_id=row["proposal_id"],
                status=str(row["status"]),
                approval_status=str(row["approval_status"]),
                draft_hash=row["draft_hash"],
                draft_json=draft_data,
                created_ts=str(row["created_ts"]),
                events=events,
            )
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def trades(
        self,
        status: str | None = None,
        ticker: str | None = None,
        limit: int = 50,
    ) -> list[TradeDTO]:
        conn = self._get_connection()
        try:
            query = "SELECT * FROM trades WHERE 1=1"
            params: list[Any] = []
            if ticker:
                query += " AND ticker = ?"
                params.append(ticker.upper().strip())
            if status == "open":
                query += " AND closed_ts IS NULL"
            elif status == "closed":
                query += " AND closed_ts IS NOT NULL"
            query += " ORDER BY id DESC LIMIT ?"
            params.append(limit)

            rows = conn.execute(query, params).fetchall()
            return [
                TradeDTO(
                    id=int(r["id"]),
                    ticker=str(r["ticker"]),
                    entry_order_id=int(r["entry_order_id"]),
                    exit_order_id=int(r["exit_order_id"])
                    if "exit_order_id" in r.keys() and r["exit_order_id"] is not None
                    else None,
                    entry_price=float(r["entry_price"]),
                    exit_price=float(r["exit_price"]) if r["exit_price"] is not None else None,
                    qty=float(r["qty"]),
                    exit_reason=r["exit_reason"],
                    opened_ts=str(r["opened_ts"]),
                    closed_ts=r["closed_ts"],
                    **self._trade_extras(conn, r),
                )
                for r in rows
            ]
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def broker_orders(self, limit: int = 50, status: str = "all") -> list[dict[str, Any]]:
        """Orders straight from the broker (legs flattened), newest first; ``status`` "open" leaves out the finished ones.

        ``ours`` marks orders the office placed (client id known to ``orders``);
        the rest were placed outside this office (dashboard, earlier installs).
        """
        office = getattr(self._runtime, "office", None)
        flow = getattr(office, "order_flow", None)
        candidates = (getattr(flow, "broker", None), getattr(office, "broker_reader", None))
        broker = next((b for b in candidates if b is not None and hasattr(b, "get_orders")), None)
        if broker is None:
            return []
        from brokers.models import OrderQuery

        orders = broker.get_orders(OrderQuery(status=status, limit=max(1, min(int(limit), 500))))
        conn = self._get_connection()
        try:
            known = {str(r[0]) for r in conn.execute("SELECT client_order_id FROM orders")}
        finally:
            if self.db_path != ":memory:":
                conn.close()

        def num(value: Any) -> float | None:
            return None if value is None else float(value)

        def ts(value: Any) -> str | None:
            return value.isoformat().replace("+00:00", "Z") if value is not None else None

        out: list[dict[str, Any]] = []

        def add(o: Any, parent: str | None) -> None:
            out.append({
                "id": str(o.id),
                "parent_id": parent,
                "client_order_id": str(o.client_order_id),
                "symbol": o.symbol,
                "side": o.side,
                "order_type": o.order_type,
                "status": o.status,
                "qty": num(o.quantity),
                "filled_qty": num(o.filled_quantity),
                "limit_price": num(o.limit_price),
                "stop_price": num(o.stop_price),
                "avg_fill_price": num(o.average_fill_price),
                "submitted_at": ts(o.submitted_at),
                "filled_at": ts(o.filled_at),
                "ours": str(o.client_order_id) in known,
            })
            for leg in getattr(o, "legs", ()) or ():
                add(leg, str(o.id))

        for order in orders:
            add(order, None)
        return out

    @staticmethod
    def _trade_extras(conn: sqlite3.Connection, r: sqlite3.Row) -> dict[str, Any]:
        keys = r.keys()
        closed = r["closed_ts"] is not None
        pnl = trade_pnl(r) if closed and "realized_pnl" in keys else None
        opened = portfolio._parse(r["opened_ts"])
        end = portfolio._parse(r["closed_ts"]) if closed else None
        stop, target = portfolio.trade_levels(conn, r)
        qty = float(r["qty"])
        done = float(r["closed_qty"] or 0.0) if "closed_qty" in keys else 0.0
        return {
            "pnl": pnl,
            "r_multiple": trade_r_multiple(r, pnl) if closed else None,
            "duration_s": (end - opened).total_seconds() if opened and end else None,
            "proposed_by": r["proposed_by"] if "proposed_by" in keys else None,
            "stop_price": stop,
            "target_price": target,
            "qty_remaining": None if closed else max(qty - done, 0.0),
        }
