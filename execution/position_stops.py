"""Finding the open positions that no stop protects at the broker, and telling the user once."""

from __future__ import annotations

import json
import logging
import time
from decimal import Decimal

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
        missing: dict[int, Decimal] = {}
        rows = self.db.connection.execute(
            "SELECT t.id, t.ticker, t.qty, t.closed_qty, o.broker_order_id FROM trades t "
            "JOIN orders o ON o.id = t.entry_order_id WHERE t.closed_ts IS NULL AND o.broker_order_id IS NOT NULL"
        ).fetchall()
        for trade in rows:
            if self._manual_close_at_broker(trade["ticker"]):
                continue  # it removed the stop to sell the shares; if it ends unfilled, the next check says so
            try:
                protected = self.broker.live_stop_quantity(trade["broker_order_id"])
            except Exception as exc:
                logger.warning("Stop of %s unreadable at the broker: %s", trade["ticker"], exc)
                continue
            remaining = Decimal(str(trade["qty"])) - Decimal(str(trade["closed_qty"] or 0))
            missing[int(trade["id"])] = max(remaining - protected, Decimal(0))
        return missing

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
