"""When and how the Market Analyst runs: fixed pre-market and macro activations."""

from __future__ import annotations

import logging
from datetime import datetime

from agents.backend import AgentSpec, ChatMessage, OutgoingMessage, StepResult
from config.office_settings import resolve_agent_llm
from scheduling.tasks import (
    ScheduledTask,
    TaskSource,
    add_trading_days,
    premarket_at,
    translate_task,
)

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

            model, endpoint = resolve_agent_llm(self.settings, "market_analyst", self.llm_env)
            spec = AgentSpec(
                name="market_analyst",
                role="market_analyst",
                model=model,
                endpoint=endpoint,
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
                            reason=f"Market Analyst message: {out.text[:80]}",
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
