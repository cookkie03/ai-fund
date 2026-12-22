"""Cycle runner driving a single ticker analysis cycle."""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Any

from agents.backend import ToolCall
from agents.harness import AgentHarness, RunCancelled, RunResult, execute_tool
from config.office_settings import OfficeSettings
from execution.order_flow import OrderFlow
from execution.order_types import Outcome
from storage.office_db import OfficeDB, parse_state_json
from storage.registry import RegistryWriter
from tools.environment import AgentEnvironment
from workflows.cycle_budget import CycleBudgetMixin
from workflows.cycle_context import CycleContextMixin
from workflows.cycle_decisions import CycleDecisionsMixin
from workflows.cycle_rules import ANALYST_AGENTS

logger = logging.getLogger(__name__)


class CycleRunner(CycleContextMixin, CycleDecisionsMixin, CycleBudgetMixin):
    """Orchestrates an analysis cycle on a single ticker from opening to PM decision."""

    def __init__(
        self,
        db: OfficeDB,
        backend: AgentHarness,
        env: AgentEnvironment,
        order_flow: OrderFlow,
        clock: Callable[[], datetime] | datetime | None,
        settings: OfficeSettings,
        registry: RegistryWriter | None,
        ticker: str,
        cycle_id: int,
        sleep_fn: Callable[[float], None] = time.sleep,
        event_log: Any = None,
        llm_env: Mapping[str, str] | None = None,
    ) -> None:
        self.db = db
        self.backend = backend
        self.env = env
        self.order_flow = order_flow
        self.clock = clock
        self.settings = settings
        self.registry = registry
        self.ticker = ticker.upper().strip()
        self.cycle_id = cycle_id
        self.sleep_fn = sleep_fn
        self.event_log = event_log
        self.llm_env = llm_env

        self._last_seen_message_id: dict[int, int] = {}
        self._init_last_seen()

    def _close_cycle(self, outcome: str) -> None:
        now = self.get_now_iso()
        self.db.close_cycle(self.cycle_id, outcome=outcome, closed_ts=now)
        # A closed cycle leaves no proposal waiting for the PM: the ones still
        # pending follow the cycle outcome (accept_order does not touch them).
        self.db.connection.execute(
            "UPDATE proposals SET status = ?, decided_ts = COALESCE(decided_ts, ?), "
            "decided_by = COALESCE(decided_by, 'portfolio_manager') "
            "WHERE cycle_id = ? AND status = 'pending'",
            ("accepted" if outcome == "accepted" else "deferred", now, self.cycle_id),
        )
        if outcome == "auto_deferred":
            self.db.write_dossier_section(self.ticker, "status", "monitoring", "system", self.get_now_iso())
        if self.event_log is not None:
            self.event_log.append(
                type="cycle.closed",
                subject=f"cycle:{self.cycle_id}",
                payload={"cycle_id": self.cycle_id, "ticker": self.ticker, "outcome": outcome},
                actor="cycle",
            )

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

    def run(self) -> str:
        """Run the cycle loop until PM decides or cycle budget is exhausted.

        Any exception inside the cycle body still closes the cycle row (as
        ``interrupted``) and returns agent statuses to idle, so cycles never
        stay open forever and slots are always freed.
        """
        suspended = False
        try:
                pm_chat_id = self.db.get_or_create_chat("portfolio_manager", self.ticker)
                self._clear_previous_decision()

                while True:
                    # 1. Check budget exhaustion
                    budget = self._get_budget_used()
                    if budget.get("total", 0) >= self.settings.budgets.cycle_budget:
                        self.db.add_inbox(
                            "warning",
                            f"Cycle budget exhausted for {self.ticker} (used: {budget.get('total')})",
                            ts=self.get_now_iso(),
                        )
                        self.db.append_message(
                            chat_id=pm_chat_id,
                            author="system",
                            text=(
                                f"Deterministic auto-deferral: cycle budget "
                                f"({self.settings.budgets.cycle_budget}) exhausted."
                            ),
                            kind="original",
                            cycle_id=self.cycle_id,
                            ts=self.get_now_iso(),
                        )
                        self._ensure_future_scheduled_task()
                        self._close_cycle("auto_deferred")
                        return "auto_deferred"

                    proposal_row = self.db.connection.execute(
                        "SELECT * FROM proposals WHERE ticker = ? AND cycle_id = ? "
                        "AND status IN ('accepted', 'deferred', 'rejected') ORDER BY id DESC LIMIT 1",
                        (self.ticker, self.cycle_id),
                    ).fetchone()
                    if proposal_row:
                        p_status = proposal_row["status"]
                        if p_status == "accepted":
                            with self.db.transaction():
                                claim = self.db.connection.execute(
                                    "UPDATE proposals SET status='processing' WHERE id=? AND status='accepted'",
                                    (proposal_row["id"],),
                                )
                                if claim.rowcount != 1:
                                    self._ensure_future_scheduled_task()
                                    self._close_cycle("auto_deferred")
                                    return "auto_deferred"
                        if p_status == "deferred":
                            self._ensure_future_scheduled_task()
                            self._close_cycle("deferred")
                            return "deferred"
                        if p_status == "rejected":
                            self._ensure_future_scheduled_task()
                            self._close_cycle("auto_deferred")
                            return "auto_deferred"
                        if p_status == "accepted":
                            try:
                                draft = self.env.current_draft(self.ticker).get("draft")
                                outcome = self._process_order_flow(
                                    proposal_row["direction"], {"draft": draft}, proposal_row["id"]
                                )
                            except Exception as exc:
                                logger.exception("Proposal order flow failed for %s", self.ticker)
                                outcome = Outcome(status="deferred", reasons=(str(exc),), action=proposal_row["direction"])
                            self._ensure_future_scheduled_task()
                            if outcome.is_submitted or outcome.is_queued or outcome.is_pending:
                                self.db.connection.execute("UPDATE proposals SET status='accepted' WHERE id=? AND status='processing'", (proposal_row["id"],))
                                self.db.write_dossier_section(self.ticker, "risk", {
                                    "verdict": "approved", "rationale": "Risk Gate passed", "guardrails": [],
                                }, "risk_gate", self.get_now_iso())
                                self._close_cycle("accepted")
                                return "accepted"
                            reasons = "; ".join(outcome.reasons) or outcome.status
                            self.db.connection.execute("UPDATE proposals SET status='deferred' WHERE id=? AND status='processing'", (proposal_row["id"],))
                            self.db.add_inbox("warning", f"Risk Gate {self.ticker}: {reasons}", ts=self.get_now_iso())
                            self.db.append_message(chat_id=pm_chat_id, author="system",
                                text=f"Auto-deferred: order not executed. Reason: {reasons}",
                                cycle_id=self.cycle_id, ts=self.get_now_iso())
                            self.db.write_dossier_section(self.ticker, "status", "monitoring", "risk_gate", self.get_now_iso())
                            self.db.write_dossier_section(self.ticker, "risk", {
                                "verdict": "declined", "rationale": reasons, "guardrails": [],
                            }, "risk_gate", self.get_now_iso())
                            self._close_cycle("auto_deferred")
                            return "auto_deferred"

                    # 2. Check PM decision in ticker_state
                    st_row = self.db.get_ticker_state(self.ticker)
                    if st_row and st_row.get("state_json"):
                        try:
                            state_data = parse_state_json(st_row)
                        except (ValueError, TypeError) as err:
                            logger.warning("Ticker state unreadable: %s", err)
                            state_data = {}
                        decision = state_data.get("decision")
                        if decision and isinstance(decision, dict):
                            status = decision.get("status")
                            action = decision.get("action")
                            if status in ("accepted", "deferred"):
                                proposal_id = self._record_direct_decision(decision)
                                if action == "defer":
                                    self._ensure_future_scheduled_task()
                                    self._close_cycle("deferred")
                                    return "deferred"
                                elif action in ("buy", "sell"):
                                    outcome = self._process_order_flow(action, state_data, proposal_id)
                                    self._ensure_future_scheduled_task()
                                    if outcome.is_submitted or outcome.is_queued or outcome.is_pending:
                                        self._close_cycle("accepted")
                                        return "accepted"
                                    else:
                                        reasons_str = (
                                            "; ".join(outcome.reasons)
                                            if outcome.reasons
                                            else outcome.status
                                        )
                                        self.db.append_message(
                                            chat_id=pm_chat_id,
                                            author="system",
                                            text=(
                                                f"Auto-deferred: order not executed ({outcome.status}). "
                                                f"Reason: {reasons_str}"
                                            ),
                                            kind="original",
                                            cycle_id=self.cycle_id,
                                            ts=self.get_now_iso(),
                                        )
                                        self._mark_not_executed(reasons_str)
                                        self._close_cycle("auto_deferred")
                                        return "auto_deferred"

                    # 3. Find agents with unread messages from other authors
                    agents_to_step: list[tuple[str, int]] = []

                    # Check analysts first
                    for analyst in ANALYST_AGENTS:
                        c_id = self.db.get_or_create_chat(analyst, self.ticker)
                        last_seen = self._last_seen_message_id.get(c_id, 0)
                        row = self.db.connection.execute(
                            """
                            SELECT COALESCE(MAX(id), 0) as max_id FROM messages
                            WHERE chat_id = ? AND id > ? AND author != ?
                            """,
                            (c_id, last_seen, analyst),
                        ).fetchone()
                        if row and row["max_id"] > last_seen:
                            agents_to_step.append((analyst, c_id))

                    if self.has_ticker_agent:
                        ticker_agent = f"ticker:{self.ticker}"
                        ticker_chat = self.db.get_or_create_chat(ticker_agent, self.ticker)
                        ticker_last_seen = self._last_seen_message_id.get(ticker_chat, 0)
                        ticker_row = self.db.connection.execute(
                            "SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ? AND id > ? AND author != ?",
                            (ticker_chat, ticker_last_seen, ticker_agent),
                        ).fetchone()
                        if ticker_row and ticker_row["m"] > ticker_last_seen:
                            agents_to_step.append((ticker_agent, ticker_chat))

                    # Check PM
                    pm_last_seen = self._last_seen_message_id.get(pm_chat_id, 0)
                    pm_row = self.db.connection.execute(
                        """
                        SELECT COALESCE(MAX(id), 0) as max_id FROM messages
                        WHERE chat_id = ? AND id > ? AND author NOT IN ('portfolio_manager', 'pm')
                        """,
                        (pm_chat_id, pm_last_seen),
                    ).fetchone()
                    if pm_row and pm_row["max_id"] > pm_last_seen:
                        agents_to_step.append(("portfolio_manager", pm_chat_id))

                    # If no agent has unread messages and PM hasn't decided, finish
                    if not agents_to_step:
                        if self._nudge_coordinator():
                            continue
                        # Nobody has unread messages -> default auto-deferral to prevent hanging
                        self._ensure_future_scheduled_task()
                        self._close_cycle("auto_deferred")
                        return "auto_deferred"

                    # Step agents in turns
                    for agent_name, chat_id in agents_to_step:
                        # Update last seen before or after step
                        cur_max_row = self.db.connection.execute(
                            "SELECT COALESCE(MAX(id), 0) as max_id FROM messages WHERE chat_id = ?",
                            (chat_id,),
                        ).fetchone()
                        cur_max = int(cur_max_row["max_id"]) if cur_max_row else 0
                        self._last_seen_message_id[chat_id] = cur_max

                        result, sent_to = self._agent_turn(agent_name, chat_id)
                        if result is None:
                            if agent_name in ("pm", "portfolio_manager") or agent_name.startswith("ticker:"):
                                self._ensure_future_scheduled_task()
                                self._close_cycle("auto_deferred")
                                return "auto_deferred"
                            continue

                        if result.content and result.finished:
                            self.db.append_message(
                                chat_id=chat_id,
                                author=agent_name,
                                text=result.content,
                                kind="original",
                                cycle_id=self.cycle_id,
                                ts=self.get_now_iso(),
                            )
                        if agent_name in ANALYST_AGENTS and result.content:
                            self._relay_to_caller(agent_name, chat_id, result.content, sent_to)

        except RunCancelled:
            # AI Fund is stopping. The cycle stays open on purpose: the next start finds it and
            # schedules the analysis again (reconcile_open_cycles).
            logger.info("Cycle %s on %s suspended: AI Fund is stopping", self.cycle_id, self.ticker)
            suspended = True
            return "interrupted"
        finally:
            # Cycle always closes: if the body exited without closing the row
            # (e.g. an unhandled exception), close it as interrupted and return
            # agents to idle so slots are freed.
            try:
                cycle = self.db.get_cycle(self.cycle_id)
                if cycle is not None and cycle["status"] == "open" and not suspended:
                    self._close_cycle("interrupted")
                # Return any agent still marked working on this cycle back to idle.
                stale = {*self.db.agents_working_on_cycle(self.cycle_id)}
                stale |= {"portfolio_manager", "ticker:" + self.ticker}
                for agent_name in sorted(stale):
                    try:
                        self.db.set_agent_status(agent_name, "idle")
                    except Exception:
                        logger.exception("Failed to idle agent %s after cycle %s", agent_name, self.cycle_id)
            except Exception:
                logger.exception("Failed to finalize cycle %s", self.cycle_id)

    def _agent_turn(self, agent_name: str, chat_id: int) -> tuple[RunResult | None, set[str]]:
        """Let the agent work until it stops asking for tools; also return whom it wrote to."""
        tools = self.env.tools_for(agent_name, chat_id=chat_id, cycle_id=self.cycle_id)
        sent_to: set[str] = set()

        def run_tool(call: ToolCall) -> str:
            if agent_name in ("pm", "portfolio_manager") and call.name in ("accept_order", "defer"):
                waiting = self._pending_analyst_replies()
                if waiting:
                    return (
                        f"Error: decision not recorded. You just wrote to {', '.join(waiting)}: "
                        "wait for their contributions and decide on the next turn."
                    )
            text = execute_tool(tools, call)
            if text.startswith("Error:"):
                logger.warning("Tool %s of %s: %s", call.name, agent_name, text)
            elif call.name == "send_message":
                sent_to.add(json.loads(text)["to_agent"])
            return text

        return self._run_agent(agent_name, chat_id, tools, run_tool), sent_to

    def _relay_to_caller(self, analyst: str, chat_id: int, text: str, sent_to: set[str]) -> None:
        """An analyst's closing reply must reach who asked, even if the model did not address it."""
        last_msg = self.db.connection.execute(
            "SELECT author FROM messages WHERE chat_id = ? AND cycle_id = ? AND author != ? ORDER BY id DESC LIMIT 1",
            (chat_id, self.cycle_id, analyst),
        ).fetchone()
        caller = last_msg["author"] if last_msg else None
        if caller in ("portfolio_manager", "pm"):
            dest = "portfolio_manager"
        elif caller and caller.startswith("ticker:"):
            dest = caller
        else:
            dest = self._coordinator()
        if dest in sent_to:
            return
        self.db.append_message(
            chat_id=self.db.get_or_create_chat(dest, self.ticker),
            author=analyst,
            text=text,
            kind="original",
            cycle_id=self.cycle_id,
            ts=self.get_now_iso(),
        )
        self._increment_budget("messages")
