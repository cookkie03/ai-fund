"""ReadModel: read-only connections and clock of the cockpit read model; the reads per area live in runtime/reads/."""

from __future__ import annotations

import logging
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from execution.risk_limits import (
    ConnRiskLimitsReader,
    RiskLimitsStore,
    defaults_from_settings,
)
from runtime.reads.analysis_map import AnalysisMapReads
from runtime.reads.bridge import BridgeReads
from runtime.reads.briefing import BriefingReads
from runtime.reads.extractors import ExtractorReads
from runtime.reads.health import HealthReads
from runtime.reads.news import NewsReads
from runtime.reads.office import OfficeReads
from runtime.reads.portfolio import PortfolioReads
from runtime.reads.settings import SettingsReads
from runtime.reads.tickers import TickerReads
from runtime.reads.timeline import TimelineReads
from runtime.reads.trade_reviews import TradeReviewReads

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)


class ReadModel(
    AnalysisMapReads,
    HealthReads,
    ExtractorReads,
    PortfolioReads,
    OfficeReads,
    TickerReads,
    SettingsReads,
    NewsReads,
    BridgeReads,
    BriefingReads,
    TimelineReads,
    TradeReviewReads,
):
    """Read-only view over the Office SQLite database."""

    def __init__(self, db_path: str | Path, runtime: Runtime | None = None) -> None:
        self.db_path = str(db_path)
        self._runtime = runtime

    def _get_connection(self) -> sqlite3.Connection:
        if self.db_path == ":memory:":
            if self._runtime and self._runtime.office:
                return self._runtime.office.db.connection
            conn = sqlite3.connect(":memory:")
            conn.row_factory = sqlite3.Row
            return conn

        # Read-only URI connection
        uri = f"file:{Path(self.db_path).resolve()}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    # --- Portfolio ---

    def _now(self) -> datetime:
        office = getattr(self._runtime, "office", None)
        try:
            return office.get_now().astimezone(UTC)
        except Exception as err:
            logger.debug("Office clock unavailable, using the system clock: %s", err)
            return datetime.now(UTC)

    def _limits_store(self, conn: sqlite3.Connection) -> RiskLimitsStore:
        office = getattr(self._runtime, "office", None)
        if office is not None:
            defaults = defaults_from_settings(office.settings.limits)
        else:
            from config.office_settings import OfficeSettings

            defaults = defaults_from_settings(OfficeSettings().limits)
        return RiskLimitsStore(ConnRiskLimitsReader(conn), defaults)  # type: ignore[arg-type]

    def _with_conn(self, fn: Any) -> Any:
        conn = self._get_connection()
        try:
            return fn(conn)
        finally:
            if self.db_path != ":memory:":
                conn.close()

    # --- Bridge & Briefing Read Endpoints ---

