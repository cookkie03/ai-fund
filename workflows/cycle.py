"""Cycle runner driving a single ticker analysis cycle."""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Any

from agents.backend import (
    AgentBackend,
    ChatMessage,
)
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

_MAX_TOOL_TURNS = 12
class CycleRunner(CycleContextMixin, CycleDecisionsMixin, CycleBudgetMixin):
    """Orchestrates an analysis cycle on a single ticker from opening to PM decision."""

    def __init__(
        self,
        db: OfficeDB,
        backend: AgentBackend,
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
        self.llm_env = llm_env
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
                                outcome = self._process_order_flow(proposal_row["direction"], {"draft": draft})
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
                                if action == "defer":
                                    self._ensure_future_scheduled_task()
                                    self._close_cycle("deferred")
                                    return "deferred"
                                elif action in ("buy", "sell"):
                                    outcome = self._process_order_flow(action, state_data)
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

                        step_res = self._step_agent(agent_name, chat_id)
                        if step_res is None:
                            if agent_name in ("pm", "portfolio_manager") or agent_name.startswith("ticker:"):
                                self._ensure_future_scheduled_task()
                                self._close_cycle("auto_deferred")
                                return "auto_deferred"
                            continue

                        # Execute tool calls; while the agent is not done, feed the results back
                        # so it can act on what it read (bounded multi-turn tool loop).
                        executed_send_keys: set[tuple[str, str, str]] = set()
                        tools = self.env.tools_for(agent_name, chat_id=chat_id, cycle_id=self.cycle_id)
                        tool_map = {t.name: t for t in tools}
                        extra_context: list[ChatMessage] = []

                        for _turn in range(_MAX_TOOL_TURNS):
                            tool_results: list[ChatMessage] = []
                            for tc in step_res.tool_calls:
                                if tc.name not in tool_map:
                                    tool_results.append(
                                        ChatMessage(
                                            role="tool",
                                            tool_call_id=tc.id,
                                            name=tc.name,
                                            content=f"Error: unknown tool '{tc.name}'",
                                        )
                                    )
                                    continue
                                if agent_name in ("pm", "portfolio_manager") and tc.name in (
                                    "accept_order",
                                    "defer",
                                ):
                                    waiting = self._pending_analyst_replies(step_res.outgoing_messages)
                                    if waiting:
                                        tool_results.append(
                                            ChatMessage(
                                                role="tool",
                                                tool_call_id=tc.id,
                                                name=tc.name,
                                                content=(
                                                    "Error: decision not recorded. "
                                                    "You just wrote to "
                                                    f"{', '.join(waiting)}: wait for their "
                                                    "contributions and decide on the next turn."
                                                ),
                                            )
                                        )
                                        continue
                                try:
                                    result = tool_map[tc.name].execute(tc)
                                    if tc.name == "send_message" and isinstance(tc.args, dict):
                                        to_ag = str(tc.args.get("to_agent", ""))
                                        top = str(tc.args.get("ticker_or_theme", ""))
                                        txt = str(tc.args.get("text", ""))
                                        executed_send_keys.add((to_ag, top, txt))
                                    tool_results.append(
                                        ChatMessage(
                                            role="tool",
                                            tool_call_id=tc.id,
                                            name=tc.name,
                                            content=json.dumps(result, default=str)[:20000],
                                        )
                                    )
                                except Exception as e:
                                    logger.warning(f"Error executing tool {tc.name}: {e}")
                                    tool_results.append(
                                        ChatMessage(
                                            role="tool",
                                            tool_call_id=tc.id,
                                            name=tc.name,
                                            content=f"Error: {e}",
                                        )
                                    )

                            if step_res.done or not step_res.tool_calls:
                                break
                            # The PM decision may already be recorded: stop asking for more turns.
                            if agent_name in ("pm", "portfolio_manager") and self._pm_has_decided():
                                break
                            extra_context.append(
                                ChatMessage(
                                    role="assistant",
                                    content=step_res.content,
                                    tool_calls=list(step_res.tool_calls),
                                )
                            )
                            extra_context.extend(tool_results)
                            next_res = self._step_agent(agent_name, chat_id, extra_context)
                            if next_res is None:
                                break
                            step_res = next_res

                        # Deliver outgoing messages not already sent via tool_call
                        for out in step_res.outgoing_messages:
                            if (out.to_agent, out.chat, out.text) not in executed_send_keys:
                                dest_agent = out.to_agent
                                if agent_name in ANALYST_AGENTS and dest_agent in ("pm", "portfolio_manager") and self.has_ticker_agent:
                                    dest_agent = f"ticker:{self.ticker}"
                                if dest_agent.startswith("ticker:") and dest_agent != f"ticker:{self.ticker}":
                                    logger.warning("Ignoring cross-ticker message to %s", dest_agent)
                                    continue
                                dest_chat_id = self.db.get_or_create_chat(dest_agent, out.chat)
                                self.db.append_message(
                                    chat_id=dest_chat_id,
                                    author=agent_name,
                                    text=out.text,
                                    kind="original",
                                    cycle_id=self.cycle_id,
                                    ts=self.get_now_iso(),
                                )
                                self._increment_budget("messages")

                        # If content text is returned with no tool calls and no outgoing messages, log it
                        if step_res.content and not step_res.tool_calls and not step_res.outgoing_messages:
                            self.db.append_message(
                                chat_id=chat_id,
                                author=agent_name,
                                text=step_res.content,
                                kind="original",
                                cycle_id=self.cycle_id,
                                ts=self.get_now_iso(),
                            )

                        # An analyst's closing reply must reach the PM even if the model did not address
                        # it explicitly: relay the final content to the PM chat of this ticker.
                        if agent_name in ANALYST_AGENTS and step_res.content:
                            last_msg = self.db.connection.execute(
                                "SELECT author FROM messages WHERE chat_id = ? AND cycle_id = ? AND author != ? ORDER BY id DESC LIMIT 1",
                                (chat_id, self.cycle_id, agent_name),
                            ).fetchone()
                            caller = last_msg["author"] if last_msg else None
                            if caller in ("portfolio_manager", "pm"):
                                dest = "portfolio_manager"
                            elif caller and caller.startswith("ticker:"):
                                dest = caller
                            else:
                                dest = f"ticker:{self.ticker}" if self.has_ticker_agent else "portfolio_manager"
                            wrote_to_dest = any(k[0] == dest for k in executed_send_keys) or any(
                                o.to_agent == dest for o in step_res.outgoing_messages
                            )
                            if not wrote_to_dest:
                                dest_chat_id = self.db.get_or_create_chat(dest, self.ticker)
                                self.db.append_message(
                                    chat_id=dest_chat_id,
                                    author=agent_name,
                                    text=step_res.content,
                                    kind="original",
                                    cycle_id=self.cycle_id,
                                    ts=self.get_now_iso(),
                                )
                                self._increment_budget("messages")

        finally:
            # Cycle always closes: if the body exited without closing the row
            # (e.g. an unhandled exception), close it as interrupted and return
            # agents to idle so slots are freed.
            try:
                cycle = self.db.get_cycle(self.cycle_id)
                if cycle is not None and cycle["status"] == "open":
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

