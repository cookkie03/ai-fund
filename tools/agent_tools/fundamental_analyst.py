"""Tools of the Fundamental Analyst."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from tools import schemas
from tools.serialize import serialize

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment


def add_fundamental_analyst_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools of the Fundamental Analyst."""
    def handle_financials(ticker: str) -> Any:
        return serialize(env.market_data.financials(ticker.upper().strip()))

    tools.append(
        make_tool(
            name="financials",
            description=(
                "Key lines of income statement, balance sheet and cash flow: 3 years and 5 quarters, newest first. "
                "null and not_reported mean the value is unknown, not zero. Payments are negative."
            ),
            input_model=schemas.FinancialsInput,
            handler=handle_financials,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_ratios(ticker: str) -> Any:
        return serialize(env.market_data.ratios(ticker.upper().strip()))

    tools.append(
        make_tool(
            name="ratios",
            description="Fetch financial ratios for a ticker.",
            input_model=schemas.RatiosInput,
            handler=handle_ratios,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_earnings_dates(ticker: str) -> Any:
        return serialize(env.market_data.earnings_dates(ticker.upper().strip()))

    tools.append(
        make_tool(
            name="earnings_dates",
            description="Fetch upcoming earnings dates and recent surprise history.",
            input_model=schemas.EarningsDatesInput,
            handler=handle_earnings_dates,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
