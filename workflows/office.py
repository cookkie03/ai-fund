"""Office engine: scheduling loop, task delivery, concurrency, and cycle coordination."""

from __future__ import annotations

import concurrent.futures
import logging
import threading
import time
from collections.abc import Callable, Mapping
from concurrent.futures import Future
from datetime import UTC, date, datetime
from typing import Any

from agents.harness import AgentHarness
from config.office_settings import OfficeSettings
from execution.order_flow import OrderFlow
from execution.system_halt import SystemHalt
from scheduling.tasks import (
    ScheduledTask,
    TaskSource,
    ensure_next_check_task,
    make_external_alert_task,
    merge_tasks,
    translate_task,
)
from storage.office_db import OfficeDB
from storage.registry import RegistryWriter
from tools.environment import AgentEnvironment
from workflows.cycle import CycleRunner
from workflows.market_analyst_activation import MarketAnalystActivationMixin
from workflows.office_maintenance import OfficeMaintenanceMixin
from workflows.pm_context import PmContextMixin
from workflows.task_rows import log_task_failure, record_delivery_failure, row_to_scheduled_task
from workflows.trade_review import TradeReviewMixin

logger = logging.getLogger(__name__)


class Office(MarketAnalystActivationMixin, PmContextMixin, OfficeMaintenanceMixin, TradeReviewMixin):
    """The Agent Office engine coordinating triggers, cycles, and agents."""

    def __init__(
        self,
        db: OfficeDB,
        backend: AgentHarness,
        env_factory: Callable[..., AgentEnvironment] | AgentEnvironment,
        order_flow: OrderFlow,
        clock: Callable[[], datetime] | datetime | None = None,
        settings: OfficeSettings | None = None,
        registry: RegistryWriter | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
        event_log: Any = None,
        llm_env: Mapping[str, str] | None = None,
    ) -> None:
        self.db = db
        self.backend = backend
        self.env_factory = env_factory
        self.order_flow = order_flow
        self.retention_interval = 7 * 86400.0  # 7 days (weekly)
        self.data_refresh_interval = 3600.0  # 1 hour
        self.clock = clock
        self.settings = settings or OfficeSettings()
        # Without the changes saved from the cockpit: what "default" means in the Settings page.
        self.factory_settings = self.settings
        self.registry = registry
        self.sleep_fn = sleep_fn
        self.event_log = event_log
        self.llm_env = llm_env

        self.halt = getattr(order_flow, "halt", None) or SystemHalt(db, event_log=event_log)
        if getattr(self.order_flow, "event_log", None) is None and event_log is not None:
            self.order_flow.event_log = event_log
        if getattr(self.halt, "_event_log", None) is None and event_log is not None:
            self.halt._event_log = event_log
        self._stop_event = threading.Event()
        self._lock = threading.RLock()
        self._active_cycles_by_ticker: dict[str, int] = {}
        # Persistent bounded worker pool owned by the Office. Cycles run here and are
        # NOT awaited by the scheduler loop, so the loop stays non-blocking.
        self._executor = concurrent.futures.ThreadPoolExecutor(
            max_workers=self.settings.max_parallel,
            thread_name_prefix="office-cycle",
        )
        # cycle_id -> Future for cycles currently running in the pool.
        self._running_futures: dict[int, Future] = {}

    def get_now(self) -> datetime:
        if self.clock is not None:
            t = self.clock() if callable(self.clock) else self.clock
        else:
            t = datetime.now(UTC)
        if t.tzinfo is None:
            t = t.replace(tzinfo=UTC)
        return t

    def get_now_iso(self) -> str:
        return self.get_now().isoformat().replace("+00:00", "Z")

    def get_env(self, cycle_id: int | None = None) -> AgentEnvironment:
        if callable(self.env_factory):
            try:
                return self.env_factory(cycle_id)
            except TypeError:
                return self.env_factory()
        return self.env_factory

    def ingest_external_alert(
        self,
        alert_type: str | TaskSource,
        ticker: str,
        reason: str,
        data: dict[str, Any] | None = None,
    ) -> int:
        """Transform external alert into an immediate ScheduledTask and enqueue into DB (US 12)."""
        now = self.get_now()
        task = make_external_alert_task(
            alert_type=alert_type,
            ticker=ticker,
            reason=reason,
            now=now,
            data=data,
        )
        task_id = self.db.enqueue_scheduled_task(
            agent=task.agent,
            chat=task.chat,
            when_ts=self.get_now_iso(),
            source=task.source.value,
            reason=task.reason,
            data=task.data,
        )
        return task_id

    def ensure_next_check_task(
        self,
        ticker: str,
        next_check_date: str | date | datetime | None,
        note: str | None = None,
    ) -> int | None:
        """See :func:`scheduling.tasks.ensure_next_check_task`."""
        return ensure_next_check_task(self.db, self.event_log, ticker, next_check_date, note)

    def deliver(self, scheduled_task: Any, wait: bool = True) -> Any:
        """Deliver a scheduled task. Opens a cycle or appends to an active cycle.

        By default (``wait=True``) the cycle body is run on the persistent worker pool
        and awaited, so callers get the cycle outcome directly. With ``wait=False`` the
        method returns immediately after submitting the cycle to the pool: this is used
        by ``run_once`` so the scheduler loop stays non-blocking while cycles run
        concurrently. A task is marked delivered once its cycle has actually been
        started (or appended to an already running cycle). Delivery errors are raised
        so the caller can apply record_task_failure / backoff.
        """
        if self.halt.is_halted():
            logger.info("Office halted: delivery suppressed")
            return None

        task = row_to_scheduled_task(scheduled_task)
        now_iso = self.get_now_iso()

        if self.event_log is not None:
            self.event_log.append(
                type="task.delivered",
                subject=f"task:{task.task_id}",
                payload={"task_id": task.task_id, "chat": task.chat, "agent": task.agent},
                actor="office",
            )

        if task.source == TaskSource.TRADE_REVIEW:
            # Marked first: a review that fails puts its own task back in the queue.
            self.db.mark_scheduled_task(int(task.task_id), status="delivered")
            future = self._executor.submit(self._run_trade_review, task)
            if wait:
                future.result()
            return "trade_review_started"

        # If Market Analyst activation outside cycles
        if self._is_market_analyst(task.agent):
            if wait:
                self._activate_market_analyst(task)
            else:
                future = self._executor.submit(self._activate_market_analyst, task)
                future.add_done_callback(log_task_failure(f"Market analyst activation {task.task_id}"))
            if task.task_id:
                self.db.mark_scheduled_task(int(task.task_id), status="delivered")
            return "market_analyst_activated"

        # Otherwise PM delivery on a ticker
        ticker = task.chat.upper().strip()

        with self._lock:
            # Check if cycle already open on this ticker
            active_cycle = self.db.get_active_cycle(ticker)
            if active_cycle is not None:
                cycle_id = active_cycle["id"]
                prompt_text = translate_task(task)
                # All or nothing: a delivery that fails halfway is retried and must not repeat a message.
                with self.db.transaction():
                    for recipient in ("portfolio_manager", f"ticker:{ticker}"):
                        c_id = self.db.get_or_create_chat(recipient, ticker)
                        self.db.append_message(
                            chat_id=c_id,
                            author="system",
                            text=f"[New task during open cycle]\n{prompt_text}",
                            kind="original",
                            cycle_id=cycle_id,
                            ts=now_iso,
                        )
                    if task.task_id:
                        self.db.mark_scheduled_task(int(task.task_id), status="delivered")
                return cycle_id

            # Open a new cycle and hand it to the worker pool (non-blocking).
            cycle_id = self.db.open_cycle(
                ticker=ticker,
                status="open",
                opened_ts=now_iso,
                budget_used={"messages": 0, "subagents": 0, "total": 0},
            )
            self._active_cycles_by_ticker[ticker] = cycle_id

        # Run the cycle body on the persistent worker pool; do not await unless asked.
        try:
            if self.event_log is not None:
                self.event_log.append(
                    type="cycle.opened",
                    subject=f"cycle:{cycle_id}",
                    payload={"cycle_id": cycle_id, "ticker": ticker},
                    actor="office",
                )
            future = self._executor.submit(self._run_cycle, task, ticker, cycle_id, now_iso)
        except Exception:
            # A cycle row that was opened but never handed to a worker must not stay open.
            self._close_opened_cycle(cycle_id, ticker, outcome="interrupted")
            with self._lock:
                self._active_cycles_by_ticker.pop(ticker, None)
            raise

        with self._lock:
            self._running_futures[cycle_id] = future
        future.add_done_callback(lambda f: self._on_cycle_done(cycle_id, f))

        # Deliver only once the cycle has actually been started on the pool.
        if task.task_id:
            self.db.mark_scheduled_task(int(task.task_id), status="delivered")

        if wait:
            return future.result()
        return cycle_id

    def _close_opened_cycle(self, cycle_id: int, ticker: str, outcome: str) -> None:
        """Close a cycle that will not be (or is no longer) run by a live worker."""
        try:
            cycle = self.db.get_cycle(cycle_id)
            if cycle is not None and cycle["status"] == "open":
                self.db.close_cycle(cycle_id, outcome=outcome, closed_ts=self.get_now_iso())
                if self.event_log is not None:
                    self.event_log.append(
                        type="cycle.closed",
                        subject=f"cycle:{cycle_id}",
                        payload={"cycle_id": cycle_id, "ticker": ticker, "outcome": outcome},
                        actor="cycle",
                    )
        except Exception:
            logger.exception("Failed to close cycle %s", cycle_id)

    def _run_cycle(self, task: ScheduledTask, ticker: str, cycle_id: int, now_iso: str) -> str:
        """Execute the cycle body in a worker thread (submitted to the persistent pool)."""
        try:
            try:
                self.order_flow.cancel_unfilled_buys(now_iso)
            except Exception:
                # The cycle goes on: the next broker sync tries again.
                logger.exception("Unfilled buys not checked before the cycle on %s", ticker)
            pm_chat_id = self.db.get_or_create_chat("portfolio_manager", ticker)
            self._compact_pm_chat(pm_chat_id, ticker, cycle_id)

            opening_prompt = self._build_pm_opening_prompt(task, ticker)
            self.db.append_message(
                chat_id=pm_chat_id,
                author="system",
                text=opening_prompt,
                kind="original",
                cycle_id=cycle_id,
                ts=now_iso,
            )

            desk = f"ticker:{ticker}"
            self.db.register_agent(desk, "ticker_agent", self.settings.get_agent(desk).model_dump(mode="json"))
            chat = self.db.get_or_create_chat(desk, ticker)
            self._compact_pm_chat(chat, ticker, cycle_id)
            self.db.append_message(chat_id=chat, author="system", text=opening_prompt,
                                   cycle_id=cycle_id, ts=now_iso)
            self.db.write_dossier_section(ticker, "status", "analyzing", desk, now_iso)
            env = self.get_env(cycle_id)
            runner = CycleRunner(
                db=self.db,
                backend=self.backend,
                env=env,
                order_flow=self.order_flow,
                clock=self.clock,
                settings=self.settings,
                registry=self.registry,
                ticker=ticker,
                cycle_id=cycle_id,
                sleep_fn=self.sleep_fn,
                event_log=self.event_log,
                llm_env=self.llm_env,
            )
            return runner.run()
        except Exception:
            logger.exception("Cycle %s on %s failed before/during execution", cycle_id, ticker)
            # Ensure the cycle row is closed even if the runner did not close it.
            self._close_opened_cycle(cycle_id, ticker, outcome="interrupted")
            raise
        finally:
            with self._lock:
                self._active_cycles_by_ticker.pop(ticker, None)
                self._running_futures.pop(cycle_id, None)

    def _on_cycle_done(self, cycle_id: int, future: Future) -> None:
        """Callback when a cycle future completes: release the slot and log errors."""
        with self._lock:
            self._running_futures.pop(cycle_id, None)
        if future.cancelled():
            return
        exc = future.exception()
        if exc is not None:
            logger.exception("Cycle %s completed with error", cycle_id, exc_info=exc)

    def run_once(self, now: datetime | None = None) -> list[str]:
        """Perform a single scheduler pass: fetch due tasks, start up to `free` cycles.

        `free = max_parallel - <cycles currently running>`. Each started cycle runs on
        the persistent worker pool and is NOT awaited here, so this method returns
        quickly. Tasks for a ticker that already has a running cycle are appended to
        that cycle and consume no slot. A failed delivery is retried later, a limited number
        of times (record_delivery_failure).
        """
        if self.halt.is_halted():
            return []

        self.check_db_size()

        now_dt = now or self.get_now()
        now_iso = now_dt.isoformat().replace("+00:00", "Z")

        # 1. Fetch pending due tasks (DB already filters due + backoff and orders by when, id).
        rows = self.db.due_scheduled_tasks(now_ts=now_iso)
        if not rows:
            return []

        raw_tasks = [row_to_scheduled_task(r) for r in rows]

        # 2. Merge queued same-chat tasks. Originals are marked only once the merged
        #    task is actually delivered, so a composite skipped for lack of a slot can
        #    still be merged again on the next pass.
        merged = merge_tasks(raw_tasks)
        merged = tuple(sorted(merged, key=lambda t: (t.when, t.task_id)))

        # 3. Free slots come from the DB, the single source of truth: max_parallel
        #    minus the cycles currently open. A task for a ticker that already has an
        #    open cycle is appended to it and consumes no slot.
        running = self.db.count_open_cycles()
        budget = self.settings.max_parallel - running
        outcomes: list[str] = []

        # 4. Start due tasks. Even with no free slot we still scan the queue to append
        #    messages to cycles that are already running (today's behaviour).
        for task in merged:
            is_market = self._is_market_analyst(task.agent)
            ticker = task.chat.upper().strip()
            active_cycle = None if is_market else self.db.get_active_cycle(ticker)
            if active_cycle is None and budget <= 0:
                continue

            ids = task.merged_from or (task.task_id,)
            if any(self.db.get_scheduled_task(int(i))["status"] != "pending" for i in ids):
                continue  # cancelled from the cockpit during this pass: the next pass reads the queue again

            try:
                res = self.deliver(task, wait=False)
            except Exception as exc:
                logger.exception("Failed delivering task %s", task.task_id)
                record_delivery_failure(self.db, task, exc, now_dt)
                continue

            if res is None:
                break  # the halt arrived during this pass: this task and the rest stay queued

            if active_cycle is None:
                budget -= 1
            outcomes.append(str(res))

            # Mark the queued tasks that were merged into this composite.
            if task.merged_from:
                primary_id = int(task.task_id) if task.task_id else None
                for orig_id_str in task.merged_from:
                    try:
                        orig_id = int(orig_id_str)
                        if orig_id != primary_id:
                            self.db.mark_scheduled_task(
                                orig_id, status="merged", merged_into=primary_id
                            )
                            if self.event_log is not None:
                                payload = {"task_id": orig_id, "merged_into": primary_id}
                                self.event_log.append("task.merged", f"task:{orig_id}", payload, "office")
                    except ValueError:
                        pass

        return outcomes

    def stop(self) -> None:
        """Signal scheduler loop to stop and shut down the worker pool."""
        self._stop_event.set()
        self.backend.close()  # agents at work stop now; their cycles resume at the next start
        try:
            self._executor.shutdown(wait=False, cancel_futures=True)
        except Exception:
            logger.exception("Error shutting down office worker pool")
