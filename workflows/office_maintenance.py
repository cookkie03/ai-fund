"""Housekeeping: DB size alerts, retention, data refresh and recovery of open cycles after a restart."""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Any

from scheduling.tasks import (
    TaskSource,
)

logger = logging.getLogger(__name__)


class OfficeMaintenanceMixin:
    """Housekeeping: DB size alerts, retention, data refresh and recovery of open cycles after a restart."""

    def check_db_size(self) -> bool:
        """Check DB size against configured db_size_alert_mb and raise inbox alert if exceeded."""
        threshold = getattr(self.settings, "db_size_alert_mb", 500)
        return self.db.check_db_size_alert(threshold, ts=self.get_now_iso())

    def run_retention(self, today: datetime | None = None) -> dict[str, int]:
        """Apply retention policies and incremental vacuum to OfficeDB (US 101)."""
        from storage.retention import RetentionPolicy, run_retention_job

        t = today or self.get_now()
        policy = RetentionPolicy(
            daily_years=self.settings.retention.daily_prices_days // 365,
            weekly_years=self.settings.retention.weekly_prices_days // 365,
            hourly_days=self.settings.retention.hourly_bars_days,
            news_full_text_days=self.settings.retention.full_news_days,
            llm_content_days=self.settings.retention.llm_logs_days,
        )
        return run_retention_job(self.db, today=t, policy=policy)

    def refresh_data(
        self, force: bool = False, kinds: list[str] | None = None, scheduler: Any = None
    ) -> dict[str, Any] | None:
        """Execute periodic pre-fetch of watchlist and portfolio data (US 89)."""
        from data.refresh import refresh_watchlist_and_portfolio

        cache = getattr(self, "data_cache", None)
        if cache is None:
            return None
        return refresh_watchlist_and_portfolio(
            cache=cache, force=force, kinds=kinds, scheduler=scheduler
        )

    def reconcile_open_cycles(self, now: datetime | None = None) -> list[int]:
        """Close every still-open cycle as ``interrupted`` and enqueue a recovery task.

        Called on Runtime start before the scheduler begins, so cycles left open by
        a previous crash/restart do not stay open forever and their analysis resumes.
        Returns the list of recovery task ids enqueued.
        """
        now_dt = now or self.get_now()
        now_iso = now_dt.isoformat().replace("+00:00", "Z")
        recovery_ids: list[int] = []

        # Never touch a cycle that a live worker owns in this process; on startup the
        # pool is empty, so every open row is an orphan from a previous run.
        with self._lock:
            live_ids = {
                int(cycle_id)
                for cycle_id, future in self._running_futures.items()
                if not future.done()
            }

        for row in self.db.list_open_cycles():
            cycle_id = int(row["id"])
            if cycle_id in live_ids:
                continue
            ticker = str(row["ticker"])

            self._close_opened_cycle(cycle_id, ticker, outcome="interrupted")
            # Agents left "working" by the dead cycle go back to idle.
            for agent_name in self.db.agents_working_on_cycle(cycle_id):
                try:
                    self.db.set_agent_status(agent_name, "idle")
                except Exception:
                    logger.exception("Failed to idle agent %s of cycle %s", agent_name, cycle_id)

            # Enqueue a recovery task so the analysis resumes on a fresh cycle.
            task_id = self.db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat=ticker,
                when_ts=now_iso,
                source=TaskSource.RECOVERY.value,
                reason=(
                    f"Recovery: cycle #{cycle_id} was interrupted on restart and needs to resume"
                ),
                data={"ticker": ticker, "recovery_of_cycle": cycle_id, "source": "recovery"},
            )
            recovery_ids.append(task_id)

        # At startup no cycle is live: clear any stale working status not tied to a cycle.
        if not live_ids:
            for agent_name in self.db.working_agent_names():
                try:
                    self.db.set_agent_status(agent_name, "idle")
                except Exception:
                    logger.exception("Failed to idle stale agent %s", agent_name)

        return recovery_ids
