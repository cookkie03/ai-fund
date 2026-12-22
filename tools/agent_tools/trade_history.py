"""The read-only search over closed trades and their reviews."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from analysis.trade_results import trade_facts
from storage.office.reviews import luca_opinion
from tools import schemas

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment

MAX_ROWS = 20


def add_trade_history_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """The read-only search over closed trades and their reviews."""

    def handle_search_trades(trade_id: int | None = None, result: str | None = None, **filters: Any) -> dict[str, Any]:
        found = []
        for trade in env.db.closed_trades(trade_id=trade_id, **filters):
            row = {"trade_id": trade["id"], "ticker": trade["ticker"], "closed": trade["closed_ts"], **trade_facts(trade)}
            pnl = row["pnl"] if row["pnl"] != "unknown" else 0
            if (result == "win" and pnl <= 0) or (result == "loss" and pnl >= 0):
                continue
            reviews = env.db.latest_trade_reviews(trade["id"])
            by_agent = next((review for review in reviews if review["author"].startswith("ticker:")), None)
            row["decision_quality"] = by_agent["decision_quality"] if by_agent else "to be reviewed"
            row["lesson"] = by_agent["lesson"] if by_agent else None
            if trade_id is not None:
                row["agent_reason"] = trade["agent_reason"] or "not recorded"
                row["portfolio_manager_reason"] = trade["decision_reason"] or "not recorded"
                row["reviews"] = [by_agent] if by_agent else []
                row["luca_opinion"] = luca_opinion(reviews) or "none"
            found.append(row)
        return {"found": len(found), "trades": found[:MAX_ROWS]}

    tools.append(
        make_tool(
            name="search_trades",
            description=(
                "Search closed trades and their reviews, newest first (at most 20 short rows). "
                "Pass trade_id alone for the full detail of one trade."
            ),
            input_model=schemas.SearchTradesInput,
            handler=handle_search_trades,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
