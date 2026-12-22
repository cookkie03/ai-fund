"""When and how the Market Analyst runs: fixed pre-market and macro activations."""

from __future__ import annotations

import logging
from datetime import datetime

from agents.backend import ChatMessage, ToolCall
from agents.harness import HarnessError, ModelReply, execute_tool
from scheduling.tasks import (
    ScheduledTask,
    TaskSource,
    add_trading_days,
    premarket_at,
    translate_task,
)
from workflows.agent_specs import build_agent_spec, llm_call_record

logger = logging.getLogger(__name__)


class MarketAnalystActivationMixin:
    """When and how the Market Analyst runs: fixed pre-market and macro activations."""

    def _is_market_analyst(self, agent_name: str) -> bool:
        norm = agent_name.lower().strip()
        return norm in ("market", "market_analyst")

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
        tools = env.tools_for("market_analyst", chat_id=chat_id)
        monitored = {w["ticker"].upper() for w in self.db.list_watchlist()}
        for position in env.broker_reader.get_positions():
            symbol = position.symbol if hasattr(position, "symbol") else position.get("symbol", "")
            monitored.add(symbol.upper())

        def run_tool(call: ToolCall) -> str:
            text = execute_tool(tools, call)
            if text.startswith("Error:"):
                logger.warning("Tool %s of the Market Analyst: %s", call.name, text)
            elif call.name == "send_message" and self._is_pm_agent(call.args["to_agent"]):
                self._wake_pm(monitored, call.args["ticker_or_theme"], call.args["text"])
            return text

        spec = build_agent_spec("market_analyst", self.settings, self.llm_env, self.db)
        messages = [
            ChatMessage(
                role="assistant" if m["author"] == "market_analyst" else "user",
                content=m["text"],
                name=m["author"],
            )
            for m in self.db.list_messages(chat_id)
        ]

        def log_reply(reply: ModelReply) -> None:
            if self.registry:
                self.registry.enqueue(llm_call_record(spec, chat_id, reply, self.get_now_iso()))

        self.db.set_agent_status("market_analyst", "working", {"theme": theme})
        try:
            self.backend.run(
                spec,
                messages,
                tools,
                run_tool=run_tool,
                max_replies=self.settings.budgets.market_analyst_activation_budget,
                on_reply=log_reply,
                labels={"theme": theme, "chat_id": chat_id},
            )
        except HarnessError as exc:
            logger.warning("Market Analyst run on %s failed: %s", theme, exc)
        finally:
            self.db.set_agent_status("market_analyst", "idle")

    def _wake_pm(self, monitored: set[str], topic: str, text: str) -> None:
        """Schedule a PM task for each monitored ticker the Market Analyst's message is about.

        The scheduler starts it when a slot is free, or adds it to the ticker's running cycle.
        """
        for symbol in sorted(s for s in monitored if s == topic.upper().strip() or s in text.upper()):
            task_id = self.db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat=symbol,
                when_ts=self.get_now_iso(),
                source=TaskSource.MARKET_MESSAGE.value,
                reason=f"Market Analyst message: {text[:80]}",
                data={"ticker": symbol, "market_message": text},
            )
            if self.event_log is not None:
                self.event_log.append(
                    type="task.enqueued",
                    subject=f"task:{task_id}",
                    payload={"task_id": task_id, "chat": symbol, "source": "market_message"},
                    actor="market_analyst",
                )

    def ensure_fixed_market_analyst_activations(
        self, now: datetime | None = None
    ) -> list[int]:
        """Generate fixed activations for Market Analyst (pre-market and macro events) (US 16)."""
        now_dt = now or self.get_now()
        today = now_dt.date()
        created_ids: list[int] = []

        # 1. Pre-market activation on trading days
        premkt_str = getattr(self.settings.schedule, "premarket_open", "09:00")
        today_premkt = premarket_at(today, premkt_str)
        if now_dt <= today_premkt and today.weekday() < 5:
            target_premkt = today_premkt
        else:
            env = self.get_env()
            cal = getattr(env, "calendar", None)
            target_premkt = premarket_at(add_trading_days(today, 1, cal), premkt_str)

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
                reason="Fixed base pre-market activation",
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
                    reason=f"Calendar macro event: {ename}",
                    data={"type": "econ_calendar", "event_id": eid, "event_name": ename},
                )
                created_ids.append(tid)

        return created_ids
