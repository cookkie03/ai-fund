"""Tools of the Sentiment Analyst."""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from tools import schemas
from tools.serialize import serialize

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment

logger = logging.getLogger(__name__)


def add_sentiment_analyst_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools of the Sentiment Analyst."""
    def handle_news_by_ticker_db(ticker: str, limit: int = 10) -> Any:
        items = env.db.query_news(ticker=ticker, limit=limit)
        if not items and env.market_data:
            # A provider error reaches the agent as a tool error: an empty list would read as "no news".
            return serialize(env.market_data.news(symbol=ticker.upper().strip(), limit=limit))
        for it in items:
            try:
                env.db.log_news_usage(news_id=it["id"], agent=agent_name, kind="read", cycle_id=cycle_id, chat_id=chat_id)
            except Exception as err:
                logger.warning("Recording news usage failed: %s", err)
        return serialize(items)

    def handle_news_by_ticker(ticker: str, limit: int = 10) -> Any:
        return handle_news_by_ticker_db(ticker=ticker, limit=limit)

    tools.append(
        make_tool(
            name="news_by_ticker",
            description="Fetch recent news articles for a specific ticker.",
            input_model=schemas.NewsByTickerInput,
            handler=handle_news_by_ticker,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_ratings(ticker: str) -> Any:
        return serialize(env.market_data.ratings(ticker.upper().strip()))

    tools.append(
        make_tool(
            name="ratings",
            description="Fetch analyst ratings for a ticker.",
            input_model=schemas.RatingsInput,
            handler=handle_ratings,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_insiders(ticker: str, limit: int = 20) -> Any:
        return serialize(env.market_data.insiders(ticker.upper().strip(), limit=limit))

    tools.append(
        make_tool(
            name="insiders",
            description="Fetch insider trading transactions for a ticker.",
            input_model=schemas.InsidersInput,
            handler=handle_insiders,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
