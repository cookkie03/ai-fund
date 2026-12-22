"""The Bridge's daily briefing summary: the office events condensed by the Bridge LLM, cached in the DB."""

from __future__ import annotations

import logging
from typing import Any

from agents.backend import ChatMessage
from agents.harness import HarnessError, ModelReply

logger = logging.getLogger(__name__)

# Cost booked for a Bridge LLM call whose backend reports none, so the daily budget still counts it.
UNREPORTED_CALL_COST = 0.01

_SUMMARY_REQUEST = (
    "Write Luca's briefing in at most three plain sentences from the facts below. "
    "Lead with what needs his action. Do not add facts.\n\nFacts:\n"
)


def briefing_facts(items: list[dict[str, Any]], portfolio: dict[str, Any] | None) -> str:
    """The briefing as plain facts: counts per item type and the portfolio value."""
    if not items:
        return "No relevant event or operation since the last check."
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
        parts.append(f"{types_count['proposal_pending']} trading proposals pending the PM.")
    if "alert" in types_count:
        parts.append(f"{types_count['alert']} alerts recorded.")
    if "halt" in types_count:
        parts.append("Warning: Trading Halt activation recorded.")
    if "agent_error" in types_count:
        parts.append(f"{types_count['agent_error']} agent errors or failures.")
    return " ".join(parts) if parts else f"{len(items)} updates recorded in the office."


class BridgeBriefingMixin:
    """The Bridge's daily briefing summary, written by the Bridge LLM from the office events."""

    def generate_briefing_summary(
        self,
        since: str,
        items: list[dict[str, Any]],
        portfolio: dict[str, Any] | None = None,
    ) -> tuple[str, str] | None:
        """Produce a concise briefing summary text, caching the result in DB.

        None when the Bridge's daily budget is spent. With no items, or when the LLM call
        fails (logged), the summary is the plain facts.
        """
        db = self.runtime.office.db
        now_iso = self.runtime.office.get_now_iso()

        cfg = self.runtime.office.settings.get_agent("bridge")
        daily_limit = getattr(cfg, "daily_budget", 10.0) or 10.0
        if self._get_daily_bridge_cost() >= daily_limit:
            return None

        facts = briefing_facts(items, portfolio)
        summary = facts
        call: tuple[Any, ModelReply] | None = None
        if items:
            from bootstrap import build_agent_spec

            spec = build_agent_spec("bridge", self.runtime.office.settings, self.runtime.env, self.runtime.office.db)
            replies: list[ModelReply] = []
            try:
                self.backend.run(
                    spec,
                    [ChatMessage(role="user", content=_SUMMARY_REQUEST + facts)],
                    [],
                    run_tool=str,  # no tools
                    max_replies=1,
                    on_reply=replies.append,
                )
            except HarnessError as exc:
                logger.warning("Bridge LLM briefing summary failed, showing the plain facts: %s", exc)
            else:
                summary = replies[0].content.strip() or facts
                call = (spec, replies[0])

        with db.transaction():
            db.connection.execute(
                """
                INSERT INTO briefing_state (key, value, updated_ts)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts
                """,
                (f"summary:{since}", summary, now_iso),
            )
            if call is not None:
                spec, reply = call
                cost = reply.usage.cost
                db.log_llm_call(
                    agent="bridge",
                    model=spec.model,
                    tokens_in=reply.usage.prompt_tokens,
                    tokens_out=reply.usage.completion_tokens,
                    cost=cost if cost is not None else UNREPORTED_CALL_COST,
                    duration_ms=reply.duration_ms,
                    prompt_hash="briefing_summary",
                    ts=now_iso,
                )

        return summary, now_iso
