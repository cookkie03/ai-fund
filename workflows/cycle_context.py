"""What each agent sees in a cycle: its spec, chat context, the situation header and coordinator nudges."""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from functools import partial

from agents.backend import AgentSpec, ChatMessage, ToolCall, ToolSpec
from agents.harness import HarnessError, ModelReply, RunCancelled, RunResult
from workflows.agent_specs import build_agent_spec, llm_call_record
from workflows.cycle_rules import (
    ANALYST_AGENTS,
    MAX_COORDINATOR_NUDGES,
    DailyBudgetExceeded,
)

logger = logging.getLogger(__name__)

_MAX_REPLIES = 12  # model replies in one agent turn, tools included


class CycleContextMixin:
    """What each agent sees in a cycle: its spec, chat context, the situation header and coordinator nudges."""

    # Account variables with the default LLM (LLM_BASE_URL, LLM_MODEL); None reads the process ones.
    llm_env: Mapping[str, str] | None = None

    def _init_last_seen(self) -> None:
        """Initialize seen message pointers so analysts only read new messages."""
        pm_chat_id = self.db.get_or_create_chat("portfolio_manager", self.ticker)
        # For PM, we want the opening message to be unread, so last_seen is set
        # to the maximum message ID *before* the current cycle's messages.
        prev_pm_msgs = self.db.connection.execute(
            """
            SELECT COALESCE(MAX(id), 0) as max_id FROM messages
            WHERE chat_id = ? AND (cycle_id IS NULL OR cycle_id != ?)
            """,
            (pm_chat_id, self.cycle_id),
        ).fetchone()
        self._last_seen_message_id[pm_chat_id] = int(prev_pm_msgs["max_id"]) if prev_pm_msgs else 0

        ticker_agent = f"ticker:{self.ticker}"
        ticker_chat = self.db.get_or_create_chat(ticker_agent, self.ticker)
        # Always True in production; a scripted test may let the PM lead the cycle.
        self.has_ticker_agent = getattr(self.backend, "has_ticker_agent", True)
        self._nudges = 0
        if self.has_ticker_agent:
            pm_row = self.db.connection.execute("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ?", (pm_chat_id,)).fetchone()
            self._last_seen_message_id[pm_chat_id] = int(pm_row["m"]) if pm_row else 0
            prev = self.db.connection.execute("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ? AND (cycle_id IS NULL OR cycle_id != ?)", (ticker_chat, self.cycle_id)).fetchone()
            self._last_seen_message_id[ticker_chat] = int(prev["m"]) if prev else 0
        else:
            prev_pm_msgs = self.db.connection.execute(
                "SELECT COALESCE(MAX(id), 0) as max_id FROM messages WHERE chat_id = ? AND (cycle_id IS NULL OR cycle_id != ?)",
                (pm_chat_id, self.cycle_id),
            ).fetchone()
            self._last_seen_message_id[pm_chat_id] = int(prev_pm_msgs["max_id"]) if prev_pm_msgs else 0
            cur_ticker = self.db.connection.execute("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ?", (ticker_chat,)).fetchone()
            self._last_seen_message_id[ticker_chat] = int(cur_ticker["m"]) if cur_ticker else 0

        # For analysts, set to current max message ID so only new messages in this cycle
        # trigger them
        for agent in ANALYST_AGENTS:
            chat_id = self.db.get_or_create_chat(agent, self.ticker)
            row = self.db.connection.execute(
                "SELECT COALESCE(MAX(id), 0) as max_id FROM messages WHERE chat_id = ?",
                (chat_id,),
            ).fetchone()
            self._last_seen_message_id[chat_id] = int(row["max_id"]) if row else 0

    def _build_chat_context(self, agent_name: str, chat_id: int) -> list[ChatMessage]:
        rows = self.db.list_messages(chat_id)
        context: list[ChatMessage] = []
        for r in rows:
            author = r["author"]
            text = r["text"]
            if author == agent_name:
                role = "assistant"
            elif author == "system":
                role = "system"
            else:
                role = "user"
            context.append(ChatMessage(role=role, content=text, name=author))
        return context

    def _situation_header(self) -> str:
        """Where and when the agent is: the models otherwise assume their training date."""
        now = self.get_now()
        return (
            f"Current date and time: {now.strftime('%Y-%m-%d %H:%M')} UTC ({now.strftime('%A')}). "
            f"Cycle #{self.cycle_id} on ticker {self.ticker}. "
            "You work autonomously: no human answers in this chat, so do not ask questions "
            "and act with the tools."
        )

    def _coordinator(self) -> str:
        return f"ticker:{self.ticker}" if self.has_ticker_agent else "portfolio_manager"

    def _nudge_coordinator(self) -> bool:
        """Wake the coordinator that stopped talking without a proposal or a decision.

        Models sometimes end a turn with prose ("shall I proceed?") as if a human were there.
        Instead of closing the cycle as auto-deferred at once, remind it twice that it must act.
        """
        if self._nudges >= MAX_COORDINATOR_NUDGES:
            return False
        self._nudges += 1
        coordinator = self._coordinator()
        chat_id = self.db.get_or_create_chat(coordinator, self.ticker)
        if coordinator.startswith("ticker:"):
            todo = (
                f"in this cycle #{self.cycle_id} you have not yet submitted any proposal (thesis and "
                "proposals from previous cycles do not count): "
                "question the specialists with send_message or, if you already have the contributions, "
                "record the thesis with write_thesis and send the proposal with submit_proposal"
            )
        else:
            todo = "question the Analysts with send_message or decide with accept_order or defer"
        self.db.append_message(
            chat_id=chat_id,
            author="system",
            text=f"No one will answer questions: proceed now, {todo}.",
            kind="original",
            cycle_id=self.cycle_id,
            ts=self.get_now_iso(),
        )
        return True

    def _pending_analyst_replies(self) -> list[str]:
        """Analysts the PM has written to in this cycle that have not yet taken their turn."""
        pending: list[str] = []
        for agent in ANALYST_AGENTS:
            chat_id = self.db.get_or_create_chat(agent, self.ticker)
            row = self.db.connection.execute(
                "SELECT COALESCE(MAX(id), 0) AS m FROM messages "
                "WHERE chat_id = ? AND cycle_id = ? AND author = 'portfolio_manager'",
                (chat_id, self.cycle_id),
            ).fetchone()
            unread = int(row["m"]) > self._last_seen_message_id.get(chat_id, 0)
            if unread:
                pending.append(agent)
        return pending

    def _run_agent(
        self, agent_name: str, chat_id: int, tools: list[ToolSpec], run_tool: Callable[[ToolCall], str]
    ) -> RunResult | None:
        """Run the agent's turn; None when it failed, or had no budget, before doing anything.

        A failed run is retried twice from where it stopped: the tools already executed are in
        ``done`` and do not run again.
        """
        done: list[ChatMessage] = []
        wait = 0.5
        for attempt in range(1, 4):
            if not self._has_daily_budget(agent_name):
                return _partial_result(done)
            spec = build_agent_spec(agent_name, self.settings, self.llm_env, self.db)
            spec.system_prompt = f"{spec.system_prompt}\n\n{self._situation_header()}".strip()
            self.db.set_agent_status(agent_name, "working", {
                "cycle_id": self.cycle_id, "ticker": self.ticker, "chat_id": chat_id,
            })
            try:
                return self.backend.run(
                    spec,
                    self._build_chat_context(agent_name, chat_id) + done,
                    tools,
                    run_tool=run_tool,
                    max_replies=_MAX_REPLIES,
                    on_reply=partial(self._log_reply, spec, chat_id),
                    keep_going=partial(self._may_continue, agent_name),
                    labels={"cycle_id": self.cycle_id, "ticker": self.ticker, "chat_id": chat_id},
                )
            except RunCancelled:
                raise
            except HarnessError as exc:
                done += exc.messages
                logger.warning("Run of %s failed (attempt %d of 3): %s", agent_name, attempt, exc)
                if attempt < 3:
                    self.sleep_fn(wait)
                    wait *= 2.0
                else:
                    self._report_agent_failure(agent_name, chat_id, exc)
            finally:
                self.db.set_agent_status(agent_name, "idle")
        return _partial_result(done)

    def _log_reply(self, spec: AgentSpec, chat_id: int, reply: ModelReply) -> None:
        """Record tokens and cost of one model reply."""
        if self.registry:
            self.registry.enqueue(llm_call_record(spec, chat_id, reply, self.get_now_iso()))

    def _may_continue(self, agent_name: str) -> bool:
        """Asked between two model calls: stop once the PM has decided or the daily budget is spent."""
        if agent_name in ("pm", "portfolio_manager") and self._pm_has_decided():
            return False
        return self._has_daily_budget(agent_name)

    def _has_daily_budget(self, agent_name: str) -> bool:
        """False, with a warning in the Inbox, when the agent has spent its daily budget."""
        try:
            self._check_daily_budget(agent_name)
        except DailyBudgetExceeded as exc:
            self.db.add_inbox("warning", str(exc), ts=self.get_now_iso())
            return False
        return True

    def _report_agent_failure(self, agent_name: str, chat_id: int, exc: Exception) -> None:
        """Tell who must know that the agent failed three times."""
        now = self.get_now_iso()
        if agent_name in ("pm", "portfolio_manager") or agent_name.startswith("ticker:"):
            # Coordinator failure -> deterministic auto-deferral + inbox
            name = "PM" if agent_name in ("pm", "portfolio_manager") else agent_name
            self.db.add_inbox("error", f"Failure of {name} on {self.ticker}: {exc}", ts=now)
            self.db.append_message(
                chat_id=self.db.get_or_create_chat("portfolio_manager", self.ticker),
                author="system",
                text=f"Auto-deferred: persistent failure of {agent_name} ({exc}).",
                cycle_id=self.cycle_id,
                ts=now,
            )
            return
        # Specialist failure -> error in its chat, and the coordinator goes on knowing it
        err_msg_id = self.db.append_message(
            chat_id=chat_id,
            author=agent_name,
            text=f"Error while processing agent {agent_name}: {exc}",
            cycle_id=self.cycle_id,
            ts=now,
        )
        self._last_seen_message_id[chat_id] = max(self._last_seen_message_id.get(chat_id, 0), err_msg_id)
        self.db.append_message(
            chat_id=self.db.get_or_create_chat(self._coordinator(), self.ticker),
            author=agent_name,
            text=f"Error report from {agent_name}: {exc}",
            cycle_id=self.cycle_id,
            ts=now,
        )


def _partial_result(done: list[ChatMessage]) -> RunResult | None:
    """What a run that did not finish leaves behind, or None if it did nothing."""
    replies = [message for message in done if message.role == "assistant"]
    if not replies:
        return None
    return RunResult(run_id="", content=replies[-1].content or "", finished=False, messages=done)
