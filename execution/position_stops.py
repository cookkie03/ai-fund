"""Comparing the open trades with the broker: shares bought, live stops and targets, positions without a stop."""

from __future__ import annotations

import json
import logging
import time
from decimal import Decimal

from execution.order_types import LiveExits
from storage.office_db import utc_now_iso

logger = logging.getLogger(__name__)

# Each check costs at least one broker request for every open position, and the broker limits the requests.
STOP_CHECK_SECONDS = 300


class PositionStopsMixin:
    """Finding the open positions that no stop protects at the broker, and telling the user once."""

    # time.monotonic() of the last check; None asks for a check at the next broker sync.
    _stops_checked_at: float | None = None

    def _stop_check_is_due(self) -> bool:
        return self._stops_checked_at is None or time.monotonic() - self._stops_checked_at >= STOP_CHECK_SECONDS

    def _shares_without_stop(self) -> dict[int, Decimal]:
        """Shares of each open trade that no live stop protects, by trade id; what cannot be read is left out."""
        self._stops_checked_at = time.monotonic()
        self._correct_bought_quantities()
        self._price_trades_closed_without_a_price()
        self.live_exits = {}
        try:
            self.live_exits = self.broker.live_exits()
            exits_read = True
        except Exception as exc:
            logger.warning("Stops and targets unreadable at the broker: %s", exc)
            exits_read = False

        missing: dict[int, Decimal] = {}
        by_own_stop: dict[str, Decimal] = {}  # shares protected by the stop of their own entry order
        rows = self.db.connection.execute(
            "SELECT t.id, UPPER(t.ticker) AS ticker, t.qty, t.closed_qty, o.broker_order_id FROM trades t "
            "JOIN orders o ON o.id = t.entry_order_id WHERE t.closed_ts IS NULL AND o.broker_order_id IS NOT NULL "
            "ORDER BY t.id"
        ).fetchall()
        for trade in rows:
            ticker = trade["ticker"]
            if self._manual_close_at_broker(ticker):
                continue  # it removed the stop to sell the shares; if it ends unfilled, the next check says so
            try:
                protected = self.broker.live_stop_quantity(trade["broker_order_id"])
            except Exception as exc:
                logger.warning("Stop of %s unreadable at the broker: %s", ticker, exc)
                continue
            remaining = Decimal(str(trade["qty"])) - Decimal(str(trade["closed_qty"] or 0))
            by_own_stop[ticker] = by_own_stop.get(ticker, Decimal(0)) + protected
            if protected >= remaining:
                missing[int(trade["id"])] = Decimal(0)
            elif exits_read:  # otherwise a stop placed by hand could be there: unknown, not missing
                missing[int(trade["id"])] = remaining - protected
        self._count_stops_placed_by_hand(rows, missing, by_own_stop)
        return missing

    def _count_stops_placed_by_hand(self, rows: list, missing: dict[int, Decimal], by_own_stop: dict[str, Decimal]) -> None:
        """Take from ``missing`` the shares protected by other stops of the ticker, and store the level of that stop."""
        for ticker, exits in self.live_exits.items():
            spare = exits.stop_quantity - by_own_stop.get(ticker, Decimal(0))
            for trade in rows:
                trade_id = int(trade["id"])
                if trade["ticker"] != ticker or spare <= 0 or not missing.get(trade_id):
                    continue
                covered = min(spare, missing[trade_id])
                spare -= covered
                missing[trade_id] -= covered
                if missing[trade_id] == 0:
                    self._store_exits_placed_by_hand(trade_id, exits)

    def _store_exits_placed_by_hand(self, trade_id: int, exits: LiveExits) -> None:
        """The trade shows the stop and the target that really work at the broker, not those of its expired order."""
        trade = self.db.get_trade(trade_id)
        if trade is None or exits.stop is None:
            return
        stop, target = float(exits.stop), None if exits.target is None else float(exits.target)
        if trade["stop_price"] == stop and target in (None, trade["target_price"]):
            return
        events = json.loads(trade["events_json"]) if trade["events_json"] else []
        events.append({"ts": utc_now_iso(), "event": "exits_found_at_broker", "stop": stop, "target": target})
        with self.db.transaction():
            self.db.update_trade_levels(trade_id, stop_price=stop, target_price=target, events=events)

    def _correct_bought_quantities(self) -> None:
        """Old versions stored only the last piece of a buy filled in several pieces: read the total from its order."""
        rows = self.db.connection.execute(
            "SELECT t.*, o.broker_order_id FROM trades t JOIN orders o ON o.id = t.entry_order_id "
            "WHERE o.broker_order_id IS NOT NULL AND ((t.closed_ts IS NULL AND COALESCE(t.closed_qty, 0) = 0) "
            "OR (t.exit_reason = 'reconciled_unknown' AND t.exit_price IS NULL AND t.realized_pnl IS NULL))"
        ).fetchall()
        for trade in rows:
            if trade["id"] in self._quantities_checked:
                continue
            try:
                order = self.broker.get_order(trade["broker_order_id"])
            except Exception as exc:
                logger.warning("Entry order of %s unreadable at the broker: %s", trade["ticker"], exc)
                continue  # tried again at the next check
            self._quantities_checked.add(trade["id"])
            side = getattr(order, "side", None)
            if order is None or str(getattr(side, "value", side)).lower() != "buy":
                continue  # after a partial sale the order is the one that protects the rest, not the buy
            bought = getattr(order, "filled_qty", None) or getattr(order, "filled_quantity", None)
            price = getattr(order, "filled_avg_price", None) or getattr(order, "average_fill_price", None)
            if bought is None or price is None or float(bought) <= float(trade["qty"]):
                continue
            events = json.loads(trade["events_json"]) if trade["events_json"] else []
            events.append({"ts": utc_now_iso(), "event": "quantity_corrected", "from": trade["qty"], "to": float(bought)})
            with self.db.transaction():
                self.db.correct_trade_quantity(trade["id"], float(bought), float(price), events)
                self.db.add_inbox(
                    "trade_quantity_corrected",
                    f"Trade {trade['id']} on {trade['ticker']}: {float(bought):g} shares bought, not {trade['qty']:g}. "
                    "Corrected from the broker's order.",
                )

    def _manual_close_at_broker(self, ticker: str) -> bool:
        return self.db.connection.execute(
            "SELECT 1 FROM orders WHERE ticker = ? AND side = 'sell' AND status = 'submitted' "
            "AND broker_order_id IS NOT NULL AND json_extract(draft_json, '$.kind') = 'manual_close'",
            (ticker,),
        ).fetchone() is not None

    def _report_missing_stops(self, missing: dict[int, Decimal], held: set[str]) -> None:
        """Warn when the shares without a stop change. The last warning is kept in the trade, so a restart does not repeat it."""
        for trade_id, shares in missing.items():
            trade = self.db.get_trade(trade_id)
            if trade is None or trade["closed_ts"] is not None or trade["ticker"].upper() not in held:
                continue
            events = json.loads(trade["events_json"]) if trade["events_json"] else []
            known = next((e["qty"] for e in reversed(events) if e.get("event") == "shares_without_stop"), 0.0)
            if float(shares) == known:
                continue
            events.append({"ts": utc_now_iso(), "event": "shares_without_stop", "qty": float(shares)})
            with self.db.transaction():
                self.db.update_trade_levels(trade_id, events=events)
                if shares > 0:
                    self.db.add_inbox(
                        "position_without_stop",
                        f"Position without a stop: {shares.normalize():f} shares of {trade['ticker']} have no stop at the broker. "
                        "Set a stop there or close the position.",
                    )
