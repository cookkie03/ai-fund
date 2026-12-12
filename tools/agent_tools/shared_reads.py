"""Tools every agent gets: ticker state, dossier, news and calendars, portfolio."""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from tools import schemas
from tools.serialize import serialize

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment

logger = logging.getLogger(__name__)


def add_shared_read_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools every agent gets: ticker state, dossier, news and calendars, portfolio."""
    def handle_read_state(ticker: str) -> dict[str, Any]:
        sym = ticker.upper().strip()
        return env._get_or_create_ticker_state(sym)

    tools.append(
        make_tool(
            name="read_state",
            description=(
                "Read shared state for a ticker (analyses, suggestions, coefficients, "
                "draft, decision)."
            ),
            input_model=schemas.ReadStateInput,
            handler=handle_read_state,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_read_dossier(ticker: str) -> dict[str, Any]:
        row = env.db.connection.execute(
            "SELECT document_json FROM dossier_versions WHERE ticker = ? "
            "ORDER BY version DESC LIMIT 1", (ticker.upper().strip(),)
        ).fetchone()
        return json.loads(row["document_json"]) if row else {}

    def handle_news_search(q: str | None = None, ticker: str | None = None, since: str | None = None, limit: int = 50) -> Any:
        items = env.db.query_news(ticker=ticker, q=q, since=since, limit=limit)
        for it in items:
            try:
                env.db.log_news_usage(news_id=it["id"], agent=agent_name, kind="read", cycle_id=cycle_id, chat_id=chat_id)
            except Exception as err:
                logger.warning("Recording news usage failed: %s", err)
        return serialize(items)

    def handle_economic_calendar(from_ts: str | None = None, to_ts: str | None = None) -> Any:
        return serialize(env.db.query_calendar(kind="macro", from_ts=from_ts, to_ts=to_ts))

    def handle_earnings_calendar(from_ts: str | None = None, to_ts: str | None = None, tickers: list[str] | None = None) -> Any:
        return serialize(env.db.query_calendar(kind="earnings", from_ts=from_ts, to_ts=to_ts, tickers=tickers))

    tools.append(
        make_tool(
            name="news_search",
            description="Search news archive by query, ticker, or timestamp.",
            input_model=schemas.NewsSearchInput,
            handler=handle_news_search,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    tools.append(
        make_tool(
            name="economic_calendar",
            description="Fetch economic calendar events.",
            input_model=schemas.EconomicCalendarInput,
            handler=handle_economic_calendar,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    tools.append(
        make_tool(
            name="earnings_calendar",
            description="Fetch earnings calendar events.",
            input_model=schemas.EarningsCalendarInput,
            handler=handle_earnings_calendar,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    tools.append(make_tool(
        name="read_dossier", description="Read the ticker dossier and senior colleague notes.",
        input_model=schemas.ReadStateInput, handler=handle_read_dossier,
        agent_name=agent_name, chat_id=chat_id,
    ))

    def handle_read_portfolio() -> dict[str, Any]:
        account = env.broker_reader.get_account()
        positions = env.broker_reader.get_positions()
        orders = env.broker_reader.get_orders()
        return {
            "account": serialize(account),
            "positions": serialize(positions),
            "orders": serialize(orders),
        }

    tools.append(
        make_tool(
            name="read_portfolio",
            description=(
                "Read portfolio account equity, cash, positions, and open/recent orders."
            ),
            input_model=schemas.ReadPortfolioInput,
            handler=handle_read_portfolio,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

