"""What each agent sees in a cycle: its spec, chat context, the situation header and coordinator nudges."""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from typing import Any

from agents.backend import (
    AgentSpec,
    ChatMessage,
    StepResult,
)
from config.defaults import DEFAULT_LLM_EFFORT, DEFAULT_LLM_ENDPOINT, DEFAULT_LLM_MODEL
from config.office_settings import resolve_agent_llm
from storage.registry import LlmCallRecord
from workflows.cycle_rules import (
    ANALYST_AGENTS,
    MAX_COORDINATOR_NUDGES,
    DailyBudgetExceeded,
)

logger = logging.getLogger(__name__)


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
        has_ticker_agent = True
        if hasattr(self.backend, "script"):
            script = self.backend.script
            if isinstance(script, Mapping):
                has_ticker_agent = any(
                    (k[0] in (ticker_agent, "ticker_agent") if isinstance(k, tuple) else k in (ticker_agent, "ticker_agent"))
                    for k in script
                )
            elif callable(script):
                code = getattr(script, "__code__", None)
                consts = [str(c) for c in (code.co_consts if code else ())]
                has_ticker_agent = any("ticker:" in c or "ticker_agent" in c for c in consts)
            else:
                has_ticker_agent = False

        self.has_ticker_agent = has_ticker_agent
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

    def _get_agent_spec(self, agent_name: str) -> AgentSpec:
        try:
            cfg = self.settings.get_agent(agent_name)
            model, endpoint = resolve_agent_llm(self.settings, agent_name, self.llm_env)
            effort = cfg.effort
            prompt = ""
            if cfg.system_prompt_path:
                try:
                    with open(cfg.system_prompt_path, encoding="utf-8") as f:
                        prompt = f.read()
                except OSError as exc:
                    logger.warning(
                        "System prompt %s of %s unreadable (%s): using the stored prompt",
                        cfg.system_prompt_path, agent_name, exc,
                    )
            prompt_hash = ""
            if not prompt:
                try:
                    from prompts.loader import load_prompt

                    prompt, prompt_hash = load_prompt(agent_name, db=self.db)
                except (FileNotFoundError, KeyError, ValueError) as exc:
                    logger.error("No system prompt for %s (%s): the agent runs without one", agent_name, exc)
        except KeyError:
            logger.warning("Agent %s is not configured: using the default LLM settings", agent_name)
            prompt_hash = ""
            model = DEFAULT_LLM_MODEL
            endpoint = DEFAULT_LLM_ENDPOINT
            effort = DEFAULT_LLM_EFFORT
            prompt = ""

        role = agent_name
        reg = self.db.get_agent(agent_name)
        if reg and reg.get("role"):
            role = reg["role"]

        return AgentSpec(
            name=agent_name,
            role=role,
            model=model,
            endpoint=endpoint,
            effort=effort,
            system_prompt=prompt,
            prompt_hash=prompt_hash,
        )

    def _build_chat_context(self, agent_name: str, chat_id: int) -> list[ChatMessage]:
        rows = self.db.list_messages(chat_id)
        context: list[ChatMessage] = [
            ChatMessage(role="system", content=self._situation_header(), name="system")
        ]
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

    def _pending_analyst_replies(self, outgoing: Sequence[Any] = ()) -> list[str]:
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
            queued = any(getattr(o, "to_agent", None) == agent for o in outgoing)
            if unread or queued:
                pending.append(agent)
        return pending

    def _step_agent(
        self,
        agent_name: str,
        chat_id: int,
        extra_context: list[ChatMessage] | None = None,
    ) -> StepResult | None:
        """Execute a step for agent with 2 retries on transient errors."""
        attempt = 0
        wait = 0.5
        while True:
            attempt += 1
            try:
                self._check_daily_budget(agent_name)
                chat_context = self._build_chat_context(agent_name, chat_id) + (extra_context or [])
                tools = self.env.tools_for(agent_name, chat_id=chat_id, cycle_id=self.cycle_id)
                agent_spec = self._get_agent_spec(agent_name)

                self.db.set_agent_status(agent_name, "working", {
                    "cycle_id": self.cycle_id, "ticker": self.ticker, "chat_id": chat_id,
                })
                try:
                    result = self.backend.step(agent_spec, chat_context, tools)
                finally:
                    self.db.set_agent_status(agent_name, "idle")

                if self.registry:
                    usage = result.usage
                    tokens_in = usage.prompt_tokens if usage else 0
                    tokens_out = usage.completion_tokens if usage else 0
                    cost = usage.cost if usage and usage.cost is not None else 0.0
                    self.registry.enqueue(
                        LlmCallRecord(
                            agent=agent_name,
                            model=agent_spec.model,
                            tokens_in=tokens_in,
                            tokens_out=tokens_out,
                            cost=cost,
                            chat_id=chat_id,
                            prompt_hash=agent_spec.prompt_hash,
                            ts=self.get_now_iso(),
                        )
                    )
                return result
            except DailyBudgetExceeded as exc:
                # No retry: a coordinator without budget ends the cycle as auto-deferred, a specialist
                # is skipped and the cycle goes on without it.
                self.db.add_inbox("warning", str(exc), ts=self.get_now_iso())
                return None
            except Exception as exc:
                if attempt <= 2:
                    self.sleep_fn(wait)
                    wait *= 2.0
                    continue
                # All 2 retries exhausted
                if agent_name in ("pm", "portfolio_manager") or agent_name.startswith("ticker:"):
                    # Coordinator failure -> deterministic auto-deferral + inbox
                    self.db.add_inbox(
                        "error",
                        f"Failure of {'PM' if agent_name in ('pm', 'portfolio_manager') else agent_name} on {self.ticker}: {exc}",
                        ts=self.get_now_iso(),
                    )
                    pm_chat_id = self.db.get_or_create_chat("portfolio_manager", self.ticker)
                    self.db.append_message(
                        chat_id=pm_chat_id,
                        author="system",
                        text=f"Auto-deferred: persistent failure of {agent_name} ({exc}).",
                        kind="original",
                        cycle_id=self.cycle_id,
                        ts=self.get_now_iso(),
                    )
                    return None
                else:
                    # Specialist failure -> write error in chat and notify PM so cycle continues
                    err_msg_id = self.db.append_message(
                        chat_id=chat_id,
                        author=agent_name,
                        text=f"Error while processing agent {agent_name}: {exc}",
                        kind="original",
                        cycle_id=self.cycle_id,
                        ts=self.get_now_iso(),
                    )
                    self._last_seen_message_id[chat_id] = max(
                        self._last_seen_message_id.get(chat_id, 0), err_msg_id
                    )

                    # Notify the coordinating agent so it can continue with the error in context.
                    dest_coord = f"ticker:{self.ticker}" if self.has_ticker_agent else "portfolio_manager"
                    pm_chat_id = self.db.get_or_create_chat(dest_coord, self.ticker)
                    self.db.append_message(
                        chat_id=pm_chat_id,
                        author=agent_name,
                        text=f"Error report from {agent_name}: {exc}",
                        kind="original",
                        cycle_id=self.cycle_id,
                        ts=self.get_now_iso(),
                    )
                    return None
