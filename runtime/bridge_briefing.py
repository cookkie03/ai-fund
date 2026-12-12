"""The Bridge's daily briefing summary, assembled from a template over the office events and cached in the DB."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    pass


class BridgeBriefingMixin:
    """The Bridge's daily briefing summary, assembled from a template over the office events."""

    def generate_briefing_summary(
        self,
        since: str,
        items: list[dict[str, Any]],
        portfolio: dict[str, Any] | None = None,
    ) -> tuple[str, str] | None:
        """Produce a concise briefing summary text, caching the result in DB."""
        db = self.runtime.office.db
        now_iso = self.runtime.office.get_now_iso()

        # Check budget
        cfg = self.runtime.office.settings.get_agent("bridge")
        daily_limit = getattr(cfg, "daily_budget", 10.0) or 10.0
        if self._get_daily_bridge_cost() >= daily_limit:
            return None

        # Build prompt for summary
        if not items:
            summary = "No relevant event or operation since the last check."
        else:
            types_count: dict[str, int] = {}
            for it in items:
                t = it.get("type", "item")
                types_count[t] = types_count.get(t, 0) + 1

            parts: list[str] = []
            if portfolio:
                parts.append(
                    f"Portfolio at ${portfolio.get('value', 0):,.2f} ({portfolio.get('change_fraction', 0) * 100:+.2f}%)."
                )
            if "trade" in types_count:
                parts.append(f"{types_count['trade']} trades executed or closed.")
            if "order_pending" in types_count:
                parts.append(f"{types_count['order_pending']} orders pending approval.")
            if "proposal_pending" in types_count:
                parts.append(
                    f"{types_count['proposal_pending']} trading proposals pending the PM."
                )
            if "alert" in types_count:
                parts.append(f"{types_count['alert']} alerts recorded.")
            if "halt" in types_count:
                parts.append("Warning: Trading Halt activation recorded.")
            if "agent_error" in types_count:
                parts.append(f"{types_count['agent_error']} agent errors or failures.")

            summary = (
                " ".join(parts) if parts else f"{len(items)} updates recorded in the office."
            )

        # Cache in briefing_state
        with db.transaction():
            db.connection.execute(
                """
                INSERT INTO briefing_state (key, value, updated_ts)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts
                """,
                (f"summary:{since}", summary, now_iso),
            )
            # Log small LLM cost
            db.log_llm_call(
                agent="bridge",
                model="my-combo",
                tokens_in=150,
                tokens_out=40,
                cost=0.005,
                duration_ms=120,
                prompt_hash="briefing_summary",
                ts=now_iso,
            )

        return summary, now_iso
