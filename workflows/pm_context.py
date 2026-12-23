"""The Portfolio Manager's opening prompt, chat compaction and the Risk Gate context it decides against."""

from __future__ import annotations

import logging
from typing import Any

from analysis.trade_results import trade_facts
from scheduling.tasks import (
    ScheduledTask,
    market_day,
    translate_task,
)
from storage.office.reviews import luca_opinion
from storage.office_db import parse_state_json

logger = logging.getLogger(__name__)

MAX_LESSONS = 3


class PmContextMixin:
    """The Portfolio Manager's opening prompt, chat compaction and the Risk Gate context it decides against."""

    def _is_pm_agent(self, agent_name: str) -> bool:
        norm = agent_name.lower().strip()
        return norm in ("pm", "portfolio_manager")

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
            prev_closed = prev_row["closed_ts"] or "unknown"
            summary_text = (
                f"[Compaction] Cycle #{prev_row['id']} ended: {prev_closed} "
                f"(outcome: {prev_row['outcome']}). Current cycle #{cycle_id} started: {now_iso}."
            )
        else:
            summary_text = f"[Compaction] First cycle #{cycle_id} started: {now_iso}."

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
            st_data = parse_state_json(st_row) or {}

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
                extras.append(f"Sector view ({sector or 'macro'}): {sector_view}")

            # Deterministic outcome of previous decision
            previous = self.db.connection.execute(
                "SELECT status, decision_reason, direction FROM proposals WHERE ticker = ? AND decided_ts IS NOT NULL "
                "ORDER BY id DESC LIMIT 1", (ticker,),
            ).fetchone()
        prev_decision = ({"action": previous["direction"], "status": previous["status"],
                          "reason": previous["decision_reason"] or "no reason recorded"} if previous else st_data.get("decision"))
        if prev_decision and isinstance(prev_decision, dict):
            act = prev_decision.get("action", "")
            stat = prev_decision.get("status", "")
            rsn = prev_decision.get("reason", "")
            extras.append(f"Outcome of previous decision: {act} ({stat}) - {rsn}")
        else:
            extras.append("Outcome of previous decision: no previous decision recorded.")
        last_cycle = self.db.connection.execute(
            "SELECT outcome, closed_ts FROM cycles WHERE ticker = ? AND status = 'closed' "
            "ORDER BY id DESC LIMIT 1", (ticker,),
        ).fetchone()
        if last_cycle and last_cycle["outcome"]:
            # What actually happened matters more than what was decided: an accepted proposal
            # whose order never left (Risk Gate, missing draft) ends the cycle as Auto-deferred.
            extras.append(
                f"Outcome of previous cycle: {last_cycle['outcome']} ({last_cycle['closed_ts']})."
            )
        extras.append(
            "This is a new cycle: the previous analysis is context, not work already done. "
            "Update the thesis with today's data."
        )

        extras.extend(self._past_lessons(ticker))

        return base_prompt + "\n\n" + "\n".join(extras)

    def _past_lessons(self, ticker: str) -> list[str]:
        """The last 3 lessons from closed trades on the ticker, with Luca's opinion next to them. The agent's and his are never mixed."""
        lines: list[str] = []
        for trade in self.db.closed_trades(ticker=ticker):
            reviews = self.db.latest_trade_reviews(trade["id"])
            by_agent = next((review for review in reviews if review["author"].startswith("ticker:")), None)
            opinion = luca_opinion(reviews)
            if not (by_agent and by_agent["lesson"]) and not opinion:
                continue
            if len(lines) == MAX_LESSONS:
                break
            facts = trade_facts(trade)
            multiple = facts["multiple_of_initial_risk"]
            risk = f"{multiple:+.2f} times the initial risk" if multiple != "unknown" else "risk multiple unknown"
            line = f"- {trade['closed_ts'][:10]}, exit {facts['exit_reason']}, {risk}, "
            if by_agent and by_agent["lesson"]:
                line += f"decision {by_agent['decision_quality']}: {by_agent['lesson']}"
            else:
                line += "no lesson from the ticker agent"
            if opinion:
                line += f"\n  {opinion}"
            lines.append(line)
        if not lines:
            return []
        return [f"Lessons from the last closed trades on {ticker} (suggestions: one trade is not a rule):", *lines]

    def build_risk_gate_context(self, ticker: str | None = None) -> Any:
        """Build fresh RiskGateContext from current broker account, positions, and limits.

        ``ticker`` is needed for a buy: without it the earnings embargo cannot be checked.
        """
        from decimal import Decimal

        from execution.earnings_embargo import earnings_fields
        from execution.risk_gate import RiskGateContext
        from execution.risk_limits import (
            active_gate_enabled,
            active_gate_limits,
        )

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
        except Exception as err:
            logger.warning("Sector map unreadable: %s", err)

        # Active version read from the DB at every evaluation, never a fixed copy taken at startup.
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
            today=market_day(self.get_now()),
            **earnings_fields(env.market_data, ticker, market_day(self.get_now()), limits),
        )
