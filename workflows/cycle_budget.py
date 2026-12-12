"""Daily LLM budget checks and per-cycle budget counters."""

from __future__ import annotations

import json
import logging

from workflows.cycle_rules import (
    DailyBudgetExceeded,
)

logger = logging.getLogger(__name__)


class CycleBudgetMixin:
    """Daily LLM budget checks and per-cycle budget counters."""

    def _check_daily_budget(self, agent_name: str) -> None:
        """Stop an agent that already spent its daily budget (settings: agents.<id>.daily_budget)."""
        try:
            limit = self.settings.get_agent(agent_name).daily_budget
        except KeyError:
            return
        if not limit:
            return
        day = self.get_now().strftime("%Y-%m-%d")
        pattern = "ticker:%" if agent_name.startswith("ticker:") else agent_name
        row = self.db.connection.execute(
            "SELECT COALESCE(SUM(cost), 0) FROM llm_calls WHERE agent LIKE ? AND ts LIKE ?",
            (pattern, f"{day}%"),
        ).fetchone()
        spent = float(row[0] or 0)
        if spent >= float(limit):
            raise DailyBudgetExceeded(
                f"Daily budget of {agent_name} exhausted: {spent:.2f} of {float(limit):.2f} USD"
            )

    def _get_budget_used(self) -> dict[str, int]:
        row = self.db.get_cycle(self.cycle_id)
        if not row or not row.get("budget_used_json"):
            return {"messages": 0, "subagents": 0, "total": 0}
        try:
            return json.loads(row["budget_used_json"])
        except (ValueError, TypeError) as err:
            logger.warning("Cycle budget usage unreadable: %s", err)
            return {"messages": 0, "subagents": 0, "total": 0}

    def _increment_budget(self, category: str) -> None:
        budget = self._get_budget_used()
        budget[category] = budget.get(category, 0) + 1
        budget["total"] = budget.get("total", 0) + 1
        self.db.connection.execute(
            "UPDATE cycles SET budget_used_json = ? WHERE id = ?",
            (json.dumps(budget), self.cycle_id),
        )

    def _mark_not_executed(self, reasons: str) -> None:
        """An accepted decision whose order never left must not look 'accepted' next time."""
        now = self.get_now_iso()
        self.db.connection.execute(
            "UPDATE proposals SET status = 'deferred' WHERE cycle_id = ? AND status IN ('pending', 'accepted')",
            (self.cycle_id,),
        )
        self.db.write_dossier_section(self.ticker, "status", "monitoring", "risk_gate", now)
        self.db.write_dossier_section(self.ticker, "risk", {
            "verdict": "declined", "rationale": reasons, "guardrails": [],
        }, "risk_gate", now)
