"""Trade manager: lifecycle of a Trade from entry to exit with events, exit reason, and trailing
stop."""

from __future__ import annotations

import json
import logging
from decimal import Decimal
from typing import Any

from execution.order_draft import parse_draft_json
from execution.order_types import BracketBroker
from execution.trade_exits import TradeExitsMixin
from execution.trailing import (
    DEFAULT_K_TRAIL,
    DEFAULT_K_TRAIL_ACT,
    TrailingState,
)
from storage.office_db import OfficeDB, parse_state_json, utc_now_iso

logger = logging.getLogger(__name__)


def _levels_known(events: list[dict[str, Any]], draft_atr_known: bool) -> bool:
    """Whether a trade's stop and ATR are real, so its stop may trail at the broker.

    Trades recorded since the sources were tracked say so in their entry event; for
    older trades the ATR is real only when the order's draft carries it.
    """
    entry = next((e for e in events if e.get("event") == "entry_filled"), None)
    if entry is not None and "stop_source" in entry and "atr_source" in entry:
        return "fallback" not in (entry["stop_source"], entry["atr_source"])
    return draft_atr_known


def resolve_proposed_by(state: dict[str, Any] | None) -> str | None:
    """Agent that proposed the trade, from the ticker's shared state.

    The `buy` suggestion with the highest conviction, otherwise the PM decision author;
    `None` if not determinable (never an invented name).
    """
    if not state:
        return None
    best: tuple[float, str] | None = None
    for agent, sug in (state.get("suggestions") or {}).items():
        if isinstance(sug, dict) and str(sug.get("direction", "")).lower() == "buy":
            conv = float(sug.get("conviction") or 0.0)
            if best is None or conv > best[0]:
                best = (conv, str(agent))
    if best is not None:
        return best[1]
    decision = state.get("decision")
    if isinstance(decision, dict):
        return decision.get("proposed_by") or ("portfolio_manager" if decision else None)
    return None


class TradeManager(TradeExitsMixin):
    """Tracks Trade lifecycle from entry to exit, managing events and trailing stop adjustments."""

    def __init__(
        self,
        db: OfficeDB,
        broker: BracketBroker,
        event_log: Any = None,
    ) -> None:
        self.db = db
        self.broker = broker
        self.event_log = event_log
        self._trailing_states: dict[str, TrailingState] = {}
        self._trade_ids: dict[str, int] = {}
        self._trade_orders: dict[str, int] = {}
        # Tickers whose stop or ATR is a placeholder: never trailed at the broker.
        self._untrailed: set[str] = set()
        self._load_open_trades()

    def _load_open_trades(self) -> None:
        """Restore trailing state from DB for any open trades on startup."""
        rows = self.db.connection.execute(
            "SELECT * FROM trades WHERE closed_ts IS NULL ORDER BY id ASC"
        ).fetchall()
        for row in rows:
            ticker = row["ticker"]
            trade_id = int(row["id"])
            order_id = int(row["entry_order_id"])
            self._trade_ids[ticker] = trade_id
            self._trade_orders[ticker] = order_id

            # Recover state from order draft or events
            order = self.db.get_order(order_id)
            entry_price = Decimal(str(row["entry_price"]))
            atr = Decimal("1.0")
            k_trail_act = DEFAULT_K_TRAIL_ACT
            k_trail = DEFAULT_K_TRAIL
            stop = entry_price - Decimal("2.0") * atr

            draft_atr_known = False
            if order and order.get("draft_json"):
                try:
                    d = parse_draft_json(order["draft_json"])
                    if d.get("stop"):
                        stop = Decimal(str(d["stop"]))
                    if d.get("atr"):
                        atr = Decimal(str(d["atr"]))
                        draft_atr_known = True
                except (ValueError, TypeError, ArithmeticError) as exc:
                    logger.warning("Draft of order %s unreadable restoring trade %s: %s", order_id, trade_id, exc)

            events = json.loads(row["events_json"]) if row["events_json"] else []
            if not _levels_known(events, draft_atr_known):
                if ticker not in self._untrailed:
                    logger.warning("Trade %s on %s has no real stop or ATR: its stop never trails", trade_id, ticker)
                self._untrailed.add(ticker)
            else:
                self._untrailed.discard(ticker)
            highest = entry_price
            active = False
            for ev in events:
                if ev.get("atr"):
                    atr = Decimal(str(ev["atr"]))
                if ev.get("k_trail_act"):
                    k_trail_act = Decimal(str(ev["k_trail_act"]))
                if ev.get("k_trail"):
                    k_trail = Decimal(str(ev["k_trail"]))
                if ev.get("price") and Decimal(str(ev["price"])) > highest:
                    highest = Decimal(str(ev["price"]))
                if ev.get("new_stop"):
                    stop = Decimal(str(ev["new_stop"]))
                if ev.get("active"):
                    active = bool(ev["active"])

            self._trailing_states[ticker] = TrailingState(
                entry=entry_price,
                atr=atr,
                k_trail_act=k_trail_act,
                k_trail=k_trail,
                active=active,
                highest=highest,
                stop=stop,
            )

    def _emit(self, type_: str, subject: str, payload: dict[str, Any]) -> None:
        if self.event_log is not None:
            self.event_log.append(type=type_, subject=subject, payload=payload, actor="trade_manager")

    def _emit_position_changed(self, ticker: str, trade_id: int, change: str, **extra: Any) -> None:
        trade = self.db.get_trade(trade_id) or {}
        qty = float(trade.get("qty") or 0.0)
        closed = float(trade.get("closed_qty") or 0.0)
        self._emit(
            "position.changed",
            f"position:{ticker}",
            {
                "ticker": ticker,
                "trade_id": trade_id,
                "change": change,
                "qty_remaining": max(qty - closed, 0.0) if trade.get("closed_ts") is None else 0.0,
                "stop_price": trade.get("stop_price"),
                "target_price": trade.get("target_price"),
                **extra,
            },
        )

    def _emit_portfolio_updated(self, reason: str, ticker: str) -> None:
        self._emit("portfolio.updated", "portfolio", {"reason": reason, "ticker": ticker})

    def _proposed_by(self, ticker: str) -> str | None:
        row = self.db.get_ticker_state(ticker)
        if not row or not row.get("state_json"):
            return None
        try:
            return resolve_proposed_by(parse_state_json(row))
        except (ValueError, TypeError) as err:
            logger.warning("Ticker state unreadable, proposer unknown: %s", err)
            return None

    def record_entry_fill(
        self,
        order_id: int | None = None,
        fill_price: Decimal | float | int | str | None = None,
        qty: Decimal | float | int | str = 0,
        atr: Decimal | float | int | str | None = None,
        k_trail_act: Decimal | float | int | str | None = None,
        k_trail: Decimal | float | int | str | None = None,
        stop_loss: Decimal | float | int | str | None = None,
        ts: str | None = None,
        entry_order_id: int | None = None,
        entry_price: Decimal | float | int | str | None = None,
        opened_ts: str | None = None,
        ticker: str | None = None,
    ) -> int:
        """Record entry fill for an order, opening a Trade and initiating trailing stop
        monitoring."""
        oid = order_id if order_id is not None else entry_order_id
        if oid is None:
            raise ValueError("order_id or entry_order_id is required")
        px = fill_price if fill_price is not None else entry_price
        if px is None:
            raise ValueError("fill_price or entry_price is required")

        order = self.db.get_order(oid)
        if not order:
            raise KeyError(f"Order {oid} not found in database")

        resolved_ticker = (ticker or order["ticker"]).upper()
        now_ts = ts or opened_ts or utc_now_iso()
        price_dec = Decimal(str(px))
        qty_dec = Decimal(str(qty))

        # Extract draft defaults if not supplied
        atr_dec = Decimal(str(atr)) if atr is not None else None
        atr_source = "fill" if atr_dec is not None else None
        stop_dec = Decimal(str(stop_loss)) if stop_loss is not None else None
        stop_source = "fill" if stop_dec is not None else None
        target_dec: Decimal | None = None
        if order.get("draft_json"):
            try:
                draft_dict = parse_draft_json(order["draft_json"])
                if atr_dec is None and draft_dict.get("atr"):
                    atr_dec = Decimal(str(draft_dict["atr"]))
                    atr_source = "draft"
                if stop_dec is None and draft_dict.get("stop"):
                    stop_dec = Decimal(str(draft_dict["stop"]))
                    stop_source = "draft"
                if draft_dict.get("take_profit"):
                    target_dec = Decimal(str(draft_dict["take_profit"]))
            except (ValueError, TypeError, ArithmeticError) as exc:
                logger.warning("Draft of order %s unreadable at entry fill: %s", oid, exc)

        if atr_dec is None:
            atr_dec = Decimal("1.0")
            atr_source = "fallback"
        if stop_dec is None:
            # No real stop known: record a placeholder and say so, never pass it off as the bracket's stop.
            stop_dec = price_dec - (Decimal("2.0") * atr_dec)
            stop_source = "fallback"
            self.db.add_inbox(
                "trade_levels_unknown",
                f"Trade on {resolved_ticker} opened without a readable stop from order {oid}: "
                f"showing a placeholder stop {stop_dec}; check the bracket at the broker.",
                ts=now_ts,
            )

        k_act_dec = Decimal(str(k_trail_act)) if k_trail_act is not None else DEFAULT_K_TRAIL_ACT
        k_t_dec = Decimal(str(k_trail)) if k_trail is not None else DEFAULT_K_TRAIL

        initial_events = [
            {
                "ts": now_ts,
                "event": "entry_filled",
                "price": float(price_dec),
                "qty": float(qty_dec),
                "atr": float(atr_dec),
                "k_trail_act": float(k_act_dec),
                "k_trail": float(k_t_dec),
                "stop": float(stop_dec),
                "stop_source": stop_source,
                "atr_source": atr_source,
            }
        ]

        trade_id = self.db.insert_trade(
            ticker=resolved_ticker,
            entry_order_id=oid,
            entry_price=float(price_dec),
            qty=float(qty_dec),
            opened_ts=now_ts,
            events=initial_events,
            stop_price=float(stop_dec),
            target_price=float(target_dec) if target_dec is not None else None,
            initial_stop=float(stop_dec),
            proposed_by=self._proposed_by(resolved_ticker),
        )

        state = TrailingState(
            entry=price_dec,
            atr=atr_dec,
            k_trail_act=k_act_dec,
            k_trail=k_t_dec,
            active=False,
            highest=price_dec,
            stop=stop_dec,
        )

        self._trailing_states[resolved_ticker] = state
        if "fallback" in (stop_source, atr_source):
            self._untrailed.add(resolved_ticker)
            logger.warning("Trade %s on %s has placeholder levels: no trailing stop", trade_id, resolved_ticker)
        else:
            self._untrailed.discard(resolved_ticker)
        self._trade_ids[resolved_ticker] = trade_id
        self._trade_orders[resolved_ticker] = oid

        # Update order status & events
        self.db.update_order_status(oid, status="filled")
        self.db.insert_order_event(
            oid,
            "filled",
            {"price": str(price_dec), "qty": str(qty_dec)},
            ts=now_ts,
        )
        self.db.add_inbox(
            "order_executed",
            f"Order {oid} filled for {resolved_ticker}: {qty_dec} @ {price_dec}",
            ts=now_ts,
        )

        if self.event_log is not None:
            self.event_log.append(
                type="trade.opened",
                subject=f"trade:{trade_id}",
                payload={
                    "trade_id": trade_id,
                    "ticker": resolved_ticker,
                    "entry_order_id": oid,
                    "entry_price": float(price_dec),
                    "qty": float(qty_dec),
                    "opened_ts": now_ts,
                },
                actor="trade_manager",
            )
            self._emit_position_changed(resolved_ticker, trade_id, "opened")
            self._emit_portfolio_updated("trade.opened", resolved_ticker)

        return trade_id

    def get_open_trade(self, ticker: str) -> dict | None:
        """Get currently open trade for a ticker."""
        row = self.db.connection.execute(
            "SELECT * FROM trades WHERE ticker = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1",
            (ticker.upper(),),
        ).fetchone()
        return dict(row) if row else None

    def get_trade(self, trade_id: int) -> dict | None:
        """Get trade by ID."""
        return self.db.get_trade(trade_id)

    def list_trades(
        self, ticker: str | None = None, open_only: bool = False
    ) -> list[dict]:
        """List trades, optionally filtered by ticker and open status."""
        query = "SELECT * FROM trades WHERE 1=1"
        params: list[Any] = []
        if ticker:
            query += " AND ticker = ?"
            params.append(ticker.upper())
        if open_only:
            query += " AND closed_ts IS NULL"
        query += " ORDER BY id ASC"
        rows = self.db.connection.execute(query, params).fetchall()
        return [dict(r) for r in rows]

