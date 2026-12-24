"""OrderFlow: owns the order lock, broker and halt; submission, approvals and broker sync live in their mixins."""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from typing import Any, Literal

from execution.active_orders import ActiveOrdersMixin
from execution.broker_sync import BrokerSyncMixin
from execution.closed_positions import ClosedPositionsMixin
from execution.order_approvals import OrderApprovalsMixin
from execution.order_cancellation import OrderCancellationMixin
from execution.order_submission import OrderSubmissionMixin
from execution.order_types import BracketBroker, LiveExits
from execution.position_stops import PositionStopsMixin
from execution.sell_submission import SellSubmissionMixin
from execution.system_halt import SystemHalt
from storage.office_db import OfficeDB

logger = logging.getLogger(__name__)


class OrderFlow(
    OrderSubmissionMixin,
    SellSubmissionMixin,
    ActiveOrdersMixin,
    OrderApprovalsMixin,
    OrderCancellationMixin,
    PositionStopsMixin,
    ClosedPositionsMixin,
    BrokerSyncMixin,
):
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
        self.halt = halt or SystemHalt(db, event_log=event_log)
        self.halt.cancel_orders = self._cancel_orders_at_halt
        self.approval_mode: Literal["auto", "manual"] = approval_mode
        self._is_market_open_fn = is_market_open
        self._lock = threading.RLock()
        # Stops and targets seen at the broker by the last check, by ticker; empty when they could not be read.
        self.live_exits: dict[str, LiveExits] = {}
        self._quantities_checked: set[int] = set()  # trades whose shares were compared with the broker's order
        self._exits_checked: set[int] = set()  # closed trades whose missing price was looked for

    def is_market_open(self) -> bool:
        if self._is_market_open_fn is not None:
            return bool(self._is_market_open_fn())
        if hasattr(self.broker, "is_market_open"):
            return bool(self.broker.is_market_open())
        return True

    # Broker word -> orders.status. "submitted" means "sent and still live at the broker", whatever
    # word the broker uses for it; the exact word is kept in order_events.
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

    def halt(self, cancel_open: bool = True) -> None:
        """Emergency stop: halts system and optionally cancels open orders."""
        with self._lock:
            self.halt.halt(cancel_open=cancel_open)

    def resume(self) -> None:
        """Resume trading after halt."""
        with self._lock:
            self.halt.resume()
