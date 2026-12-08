"""Office engine: scheduling loop, task delivery, concurrency, and cycle coordination."""

from __future__ import annotations

import concurrent.futures
import json
import logging
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future
from datetime import UTC, date, datetime
from typing import Any

from agents.backend import AgentBackend, AgentSpec, ChatMessage, OutgoingMessage, StepResult
from config.office_settings import OfficeSettings
from execution.order_flow import OrderFlow, SystemHalt
from storage.office_db import OfficeDB
from storage.registry import RegistryWriter
from tools.environment import AgentEnvironment
from workflows.cycle import CycleRunner
from workflows.scheduling import (
    ScheduledTask,
    TaskSource,
    _add_trading_days,
    ensure_next_check_task,
    make_external_alert_task,
    merge_tasks,
    record_task_failure,
    translate_task,
)

logger = logging.getLogger(__name__)


def _to_scheduled_task(raw: Any) -> ScheduledTask:
    if isinstance(raw, ScheduledTask):
        return raw
    if isinstance(raw, dict):
        src_val = raw.get("source", "agent")
        try:
            source = TaskSource(src_val)
        except ValueError:
            source = TaskSource.AGENT

        when_raw = raw.get("when") or raw.get("when_ts")
        if isinstance(when_raw, str):
            when_dt = datetime.fromisoformat(when_raw.replace("Z", "+00:00"))
        elif isinstance(when_raw, datetime):
            when_dt = when_raw
        else:
            when_dt = datetime.now(UTC)
        if when_dt.tzinfo is None:
            when_dt = when_dt.replace(tzinfo=UTC)

        next_raw = raw.get("next_attempt_ts") or raw.get("next_attempt_not_before")
        next_dt = None
        if isinstance(next_raw, str):
            next_dt = datetime.fromisoformat(next_raw.replace("Z", "+00:00"))
            if next_dt.tzinfo is None:
                next_dt = next_dt.replace(tzinfo=UTC)
        elif isinstance(next_raw, datetime):
            next_dt = next_raw if next_raw.tzinfo else next_raw.replace(tzinfo=UTC)

        data = raw.get("data")
        if data is None and raw.get("data_json"):
            try:
                data = json.loads(raw["data_json"])
            except Exception:
                data = {}

        return ScheduledTask(
            agent=raw.get("agent", "portfolio_manager"),
            chat=raw.get("chat", ""),
            when=when_dt,
            source=source,
            reason=raw.get("reason", ""),
            data=data or {},
            task_id=str(raw.get("id") or raw.get("task_id", "")),
            attempts=int(raw.get("attempts", 0)),
            next_attempt_not_before=next_dt,
        )
    raise TypeError(f"Cannot convert {type(raw)} to ScheduledTask")


def _log_failure(label: str) -> Callable[[Future], None]:
    """Done-callback that logs a background job's exception instead of losing it."""

    def _callback(future: Future) -> None:
        if not future.cancelled() and future.exception() is not None:
            logger.error("%s failed", label, exc_info=future.exception())

    return _callback


class Office:
    """The Agent Office engine coordinating triggers, cycles, and agents."""

    def __init__(
        self,
        db: OfficeDB,
        backend: AgentBackend,
        env_factory: Callable[..., AgentEnvironment] | AgentEnvironment,
        order_flow: OrderFlow,
        clock: Callable[[], datetime] | datetime | None = None,
        settings: OfficeSettings | None = None,
        registry: RegistryWriter | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
        event_log: Any = None,
    ) -> None:
        self.db = db
        self.backend = backend
        self.env_factory = env_factory
        self.order_flow = order_flow
        self.retention_interval = 7 * 86400.0  # 7 days (weekly)
        self.data_refresh_interval = 3600.0  # 1 hour
        self.clock = clock
        self.settings = settings or OfficeSettings()
        self.registry = registry
        self.sleep_fn = sleep_fn
        self.event_log = event_log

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

    def build_risk_gate_context(self) -> Any:
        """Build fresh RiskGateContext from current broker account, positions, and limits."""
        from decimal import Decimal

        from execution.risk_gate import RiskGateContext
        from execution.risk_limits import active_gate_enabled, active_gate_limits

        env = self.get_env()
        reader = getattr(self, "broker_reader", None) or getattr(env, "broker_reader", None)
        account = reader.get_account() if reader else {}
        positions = reader.get_positions() if reader else ()

        equity_val = getattr(account, "equity", None)
        if equity_val is None and isinstance(account, dict):
            equity_val = account.get("equity")
        equity = Decimal(str(equity_val)) if equity_val is not None else Decimal("100000.0")

        cash_val = getattr(account, "cash", None)
        if cash_val is None and isinstance(account, dict):
            cash_val = account.get("cash")
        cash = Decimal(str(cash_val)) if cash_val is not None else Decimal("50000.0")

        pos_dict: dict[str, Decimal] = {}
        for p in positions:
            sym = getattr(p, "symbol", "") if hasattr(p, "symbol") else p.get("symbol", "")
            mv = getattr(p, "market_value", None)
            if mv is None:
                qty = Decimal(str(getattr(p, "quantity", 0)))
                price = Decimal(
                    str(getattr(p, "current_price", 0) or getattr(p, "average_entry_price", 0))
                )
                mv = qty * price
            pos_dict[sym.upper()] = Decimal(str(mv))

        sector_map: dict[str, str] = {}
        try:
            rows = self.db.connection.execute("SELECT symbol, sector FROM securities").fetchall()
            for r in rows:
                if r["sector"]:
                    sector_map[r["symbol"].upper()] = r["sector"]
        except Exception:
            pass

        # Versione attiva nel DB letta a ogni valutazione, mai una copia fissa all'avvio.
        limits = active_gate_limits(self.db, self.settings.limits)
        enabled = active_gate_enabled(self.db, self.settings.limits)

        return RiskGateContext(
            equity=equity,
            cash=cash,
            positions=pos_dict,
            sector_map=sector_map,
            open_positions_count=len(positions),
            limits=limits,
            enabled=enabled,
            today=self.get_now().date(),
        )

    def _is_pm_agent(self, agent_name: str) -> bool:
        norm = agent_name.lower().strip()
        return norm in ("pm", "portfolio_manager")

    def _is_market_analyst(self, agent_name: str) -> bool:
        norm = agent_name.lower().strip()
        return norm in ("market", "market_analyst")

    def _compact_pm_chat(self, chat_id: int, ticker: str, cycle_id: int) -> None:
        now_iso = self.get_now_iso()
        prev_row = self.db.connection.execute(
            """
            SELECT id, closed_ts, outcome FROM cycles
            WHERE ticker = ? AND id != ?
            ORDER BY id DESC LIMIT 1
            """,
            (ticker, cycle_id),
        ).fetchone()

        if prev_row:
            prev_closed = prev_row["closed_ts"] or "sconosciuto"
            summary_text = (
                f"[Compattazione] Ciclo #{prev_row['id']} terminato: {prev_closed} "
                f"(esito: {prev_row['outcome']}). Inizio ciclo attuale #{cycle_id}: {now_iso}."
            )
        else:
            summary_text = f"[Compattazione] Inizio primo ciclo #{cycle_id}: {now_iso}."

        self.db.compact_chat(
            chat_id=chat_id,
            summary_text=summary_text,
            author="system",
            cycle_id=cycle_id,
            ts=now_iso,
        )

    def _build_pm_opening_prompt(self, task: ScheduledTask, ticker: str) -> str:
        base_prompt = translate_task(task)
        extras: list[str] = []

        # Latest sector view
        with self._lock:
            sec_row = self.db.connection.execute(
                "SELECT sector FROM securities WHERE UPPER(symbol) = UPPER(?)",
                (ticker,),
            ).fetchone()
            sector = sec_row["sector"] if sec_row and sec_row["sector"] else None

            st_row = self.db.get_ticker_state(ticker)
            st_data = json.loads(st_row["state_json"]) if st_row and st_row.get("state_json") else {}

            sector_view = st_data.get("sector_view")
            if not sector_view and sector:
                perf_row = self.db.connection.execute(
                    "SELECT perf_json FROM sector_performance WHERE sector = ? "
                    "ORDER BY ts DESC LIMIT 1",
                    (sector,),
                ).fetchone()
                if perf_row:
                    sector_view = perf_row["perf_json"]

            if sector_view:
                extras.append(f"Visione di settore ({sector or 'macro'}): {sector_view}")

            # Deterministic outcome of previous decision
            previous = self.db.connection.execute(
                "SELECT status, reason, direction FROM proposals WHERE ticker = ? AND decided_ts IS NOT NULL "
                "ORDER BY id DESC LIMIT 1", (ticker,),
            ).fetchone()
        prev_decision = ({"action": previous["direction"], "status": previous["status"],
                          "reason": previous["reason"]} if previous else st_data.get("decision"))
        if prev_decision and isinstance(prev_decision, dict):
            act = prev_decision.get("action", "")
            stat = prev_decision.get("status", "")
            rsn = prev_decision.get("reason", "")
            extras.append(f"Esito decisione precedente: {act} ({stat}) - {rsn}")
        else:
            extras.append("Esito decisione precedente: nessuna decisione precedente registrata.")
        last_cycle = self.db.connection.execute(
            "SELECT outcome, closed_ts FROM cycles WHERE ticker = ? AND status = 'closed' "
            "ORDER BY id DESC LIMIT 1", (ticker,),
        ).fetchone()
        if last_cycle and last_cycle["outcome"]:
            # What actually happened matters more than what was decided: an accepted proposal
            # whose order never left (Risk Gate, missing draft) ends the cycle as Rimando.
            extras.append(
                f"Esito del ciclo precedente: {last_cycle['outcome']} ({last_cycle['closed_ts']})."
            )
        extras.append(
            "Questo è un nuovo ciclo: l'analisi precedente è contesto, non lavoro già fatto. "
            "Aggiorna la tesi con i dati di oggi."
        )

        extras.append("Puoi formulare una lezione di una riga sulla decisione precedente.")

        return base_prompt + "\n\n" + "\n".join(extras)

    def _activate_market_analyst(self, task: ScheduledTask) -> None:
        """Run Market Analyst standalone activation on theme chat."""
        theme = task.chat.strip()
        chat_id = self.db.get_or_create_chat("market_analyst", theme)
        now_iso = self.get_now_iso()

        prompt = translate_task(task)
        self.db.append_message(
            chat_id=chat_id,
            author="system",
            text=prompt,
            kind="original",
            ts=now_iso,
        )

        env = self.get_env()
        budget_limit = self.settings.budgets.market_analyst_activation_budget
        budget_used = 0

        # Monitored tickers: watchlist + portfolio
        watchlist_tickers = {w["ticker"].upper() for w in self.db.list_watchlist()}
        positions = env.broker_reader.get_positions()
        portfolio_tickers = {
            (getattr(p, "symbol", "") if hasattr(p, "symbol") else p.get("symbol", "")).upper()
            for p in positions
        }
        monitored = watchlist_tickers | portfolio_tickers

        while budget_used < budget_limit:
            budget_used += 1
            tools = env.tools_for("market_analyst", chat_id=chat_id)
            tool_map = {t.name: t for t in tools}

            msgs = self.db.list_messages(chat_id)
            chat_context = [
                ChatMessage(
                    role="assistant" if m["author"] == "market_analyst" else "user",
                    content=m["text"],
                    name=m["author"],
                )
                for m in msgs
            ]

            spec = AgentSpec(
                name="market_analyst",
                role="market_analyst",
                model=self.settings.get_agent("market_analyst").model,
                endpoint=self.settings.get_agent("market_analyst").endpoint,
                effort=self.settings.get_agent("market_analyst").effort,
            )

            self.db.set_agent_status("market_analyst", "working", {"theme": theme})
            try:
                res: StepResult = self.backend.step(spec, chat_context, tools)
            except Exception as e:
                logger.warning(f"Market analyst step failed: {e}")
                break
            finally:
                self.db.set_agent_status("market_analyst", "idle")

            # Execute tools
            for tc in res.tool_calls:
                if tc.name in tool_map:
                    try:
                        tool_map[tc.name].execute(tc)
                    except Exception as e:
                        logger.warning(f"Error in market analyst tool {tc.name}: {e}")

            # Check messages to PM
            all_outgoing = list(res.outgoing_messages)
            for tc in res.tool_calls:
                if tc.name == "send_message" and isinstance(tc.args, dict):
                    all_outgoing.append(
                        OutgoingMessage(
                            to_agent=str(tc.args.get("to_agent", "")),
                            chat=str(tc.args.get("ticker_or_theme", "")),
                            text=str(tc.args.get("text", "")),
                        )
                    )

            for out in all_outgoing:
                if self._is_pm_agent(out.to_agent):
                    # Check which monitored tickers are touched
                    touched: set[str] = set()
                    out_chat = out.chat.upper().strip()
                    if out_chat in monitored:
                        touched.add(out_chat)
                    for sym in monitored:
                        if sym in out.text.upper():
                            touched.add(sym)

                    # Produce scheduled task source=market_message per ticker
                    for sym in sorted(touched):
                        t_id = self.db.enqueue_scheduled_task(
                            agent="portfolio_manager",
                            chat=sym,
                            when_ts=self.get_now_iso(),
                            source=TaskSource.MARKET_MESSAGE.value,
                            reason=f"Messaggio Market Analyst: {out.text[:80]}",
                            data={"ticker": sym, "market_message": out.text},
                        )
                        # The scheduler starts it as soon as a slot is free (or appends
                        # it to the ticker's running cycle); never start cycles from here.
                        if self.event_log is not None:
                            self.event_log.append(
                                type="task.enqueued",
                                subject=f"task:{t_id}",
                                payload={"task_id": t_id, "chat": sym, "source": "market_message"},
                                actor="market_analyst",
                            )

            if res.done or (not res.tool_calls and not res.outgoing_messages):
                break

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
        """Vedi :func:`workflows.scheduling.ensure_next_check_task`."""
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

        task = _to_scheduled_task(scheduled_task)
        now_iso = self.get_now_iso()

        if self.event_log is not None:
            self.event_log.append(
                type="task.delivered",
                subject=f"task:{task.task_id}",
                payload={"task_id": task.task_id, "chat": task.chat, "agent": task.agent},
                actor="office",
            )

        # If Market Analyst activation outside cycles
        if self._is_market_analyst(task.agent):
            if wait:
                self._activate_market_analyst(task)
            else:
                future = self._executor.submit(self._activate_market_analyst, task)
                future.add_done_callback(_log_failure(f"Market analyst activation {task.task_id}"))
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
                for recipient in ("portfolio_manager", f"ticker:{ticker}"):
                    c_id = self.db.get_or_create_chat(recipient, ticker)
                    self.db.append_message(
                        chat_id=c_id,
                        author="system",
                        text=f"[Nuovo task durante ciclo aperto]\n{prompt_text}",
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

        if self.event_log is not None:
            self.event_log.append(
                type="cycle.opened",
                subject=f"cycle:{cycle_id}",
                payload={"cycle_id": cycle_id, "ticker": ticker},
                actor="office",
            )

        # Run the cycle body on the persistent worker pool; do not await unless asked.
        try:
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

    def check_db_size(self) -> bool:
        """Check DB size against configured db_size_alert_mb and raise inbox alert if exceeded."""
        threshold = getattr(self.settings, "db_size_alert_mb", 500)
        return self.db.check_db_size_alert(threshold, ts=self.get_now_iso())

    def ensure_fixed_market_analyst_activations(
        self, now: datetime | None = None
    ) -> list[int]:
        """Generate fixed activations for Market Analyst (pre-market and macro events) (US 16)."""
        now_dt = now or self.get_now()
        today = now_dt.date()
        created_ids: list[int] = []

        # 1. Pre-market activation on trading days
        premkt_str = getattr(self.settings.schedule, "premarket_open", "09:00")
        try:
            hour_str, min_str = premkt_str.split(":")
            premkt_hour, premkt_min = int(hour_str), int(min_str)
        except Exception:
            premkt_hour, premkt_min = 9, 0

        today_premkt = datetime.combine(today, datetime.min.time(), tzinfo=UTC).replace(
            hour=premkt_hour, minute=premkt_min
        )
        if now_dt <= today_premkt and today.weekday() < 5:
            target_premkt = today_premkt
        else:
            env = self.get_env()
            cal = getattr(env, "calendar", None)
            next_tday = _add_trading_days(today, 1, cal)
            target_premkt = datetime.combine(next_tday, datetime.min.time(), tzinfo=UTC).replace(
                hour=premkt_hour, minute=premkt_min
            )

        target_str = target_premkt.date().isoformat()
        row = self.db.connection.execute(
            """
            SELECT id FROM scheduled_tasks
            WHERE agent = 'market_analyst'
              AND source = ?
              AND SUBSTR(when_ts, 1, 10) = ?
              AND (reason LIKE '%pre-market%' OR data_json LIKE '%"type": "pre_market"%')
            LIMIT 1
            """,
            (TaskSource.FIXED_BASE.value, target_str),
        ).fetchone()
        if not row:
            tid = self.db.enqueue_scheduled_task(
                agent="market_analyst",
                chat="Macro",
                when_ts=target_premkt.isoformat().replace("+00:00", "Z"),
                source=TaskSource.FIXED_BASE.value,
                reason="Attivazione fissa pre-market",
                data={"type": "pre_market"},
            )
            created_ids.append(tid)

        # 2. Upcoming macro events from econ_calendar
        now_iso = now_dt.isoformat().replace("+00:00", "Z")
        econ_rows = self.db.connection.execute(
            """
            SELECT event_id, event_name, event_ts FROM econ_calendar
            WHERE event_ts >= ?
            ORDER BY event_ts ASC LIMIT 20
            """,
            (now_iso,),
        ).fetchall()
        for erow in econ_rows:
            eid = erow["event_id"]
            ename = erow["event_name"]
            ets = erow["event_ts"]
            check_row = self.db.connection.execute(
                """
                SELECT id FROM scheduled_tasks
                WHERE agent = 'market_analyst'
                  AND source = ?
                  AND (data_json LIKE ? OR reason LIKE ?)
                LIMIT 1
                """,
                (TaskSource.FIXED_BASE.value, f'%"{eid}"%', f"%{ename}%"),
            ).fetchone()
            if not check_row:
                tid = self.db.enqueue_scheduled_task(
                    agent="market_analyst",
                    chat="Macro",
                    when_ts=ets,
                    source=TaskSource.FIXED_BASE.value,
                    reason=f"Evento macro calendario: {ename}",
                    data={"type": "econ_calendar", "event_id": eid, "event_name": ename},
                )
                created_ids.append(tid)

        return created_ids

    def run_once(self, now: datetime | None = None) -> list[str]:
        """Perform a single scheduler pass: fetch due tasks, start up to `free` cycles.

        `free = max_parallel - <cycles currently running>`. Each started cycle runs on
        the persistent worker pool and is NOT awaited here, so this method returns
        quickly. Tasks for a ticker that already has a running cycle are appended to
        that cycle and consume no slot. Delivery errors use record_task_failure / backoff.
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

        raw_tasks = [_to_scheduled_task(r) for r in rows]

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

            try:
                res = self.deliver(task, wait=False)
            except Exception as exc:
                logger.error(f"Failed delivering task {task.task_id}: {exc}")
                failed_task = record_task_failure(task, now_dt)
                next_iso = (
                    failed_task.next_attempt_not_before.isoformat().replace("+00:00", "Z")
                    if failed_task.next_attempt_not_before
                    else None
                )
                if task.task_id:
                    self.db.mark_scheduled_task(
                        int(task.task_id), status="failed", next_attempt_ts=next_iso
                    )
                continue

            if active_cycle is None:
                budget -= 1
            outcomes.append(str(res) if res is not None else "submitted")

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
                    except ValueError:
                        pass

        return outcomes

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

    def stop(self) -> None:
        """Signal scheduler loop to stop and shut down the worker pool."""
        self._stop_event.set()
        try:
            self._executor.shutdown(wait=False, cancel_futures=True)
        except Exception:
            logger.exception("Error shutting down office worker pool")
