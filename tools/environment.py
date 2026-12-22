"""AgentEnvironment: what an agent can read and do, assembled into its tool list per role."""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from datetime import UTC, datetime
from decimal import Decimal
from functools import partial
from typing import Any

from agents.backend import ToolSpec
from storage.office_db import OfficeDB, parse_state_json
from tools import schemas
from tools.agent_tools.analysts import add_analyst_tools
from tools.agent_tools.fundamental_analyst import add_fundamental_analyst_tools
from tools.agent_tools.market_analyst import add_market_analyst_tools
from tools.agent_tools.messaging import add_messaging_tools
from tools.agent_tools.portfolio_manager import add_portfolio_manager_tools
from tools.agent_tools.risk_analyst import add_risk_analyst_tools
from tools.agent_tools.sentiment_analyst import add_sentiment_analyst_tools
from tools.agent_tools.shared_reads import add_shared_read_tools
from tools.agent_tools.technical_analyst import add_technical_analyst_tools
from tools.agent_tools.ticker_agent import add_ticker_agent_tools
from tools.agent_tools.trade_history import add_trade_history_tools
from tools.agent_tools.watchlist import add_watchlist_tools
from tools.drafting import DraftingMixin
from tools.protocols import BrokerReader, MarketData
from tools.serialize import serialize

logger = logging.getLogger(__name__)


class AgentEnvironment(DraftingMixin):
    """Agent tool environment providing role-scoped, validated tools."""

    def __init__(
        self,
        db: OfficeDB,
        market_data: MarketData,
        broker_reader: BrokerReader,
        clock: Callable[[], datetime] | None = None,
        now: Callable[[], datetime] | datetime | None = None,
        logger: (
            Callable[[str, int | None, str, dict[str, Any], Any, str | None], Any] | None
        ) = None,
        subagent_caller: Callable[[str], Any] | None = None,
        on_accept: Callable[[str, str, str], Any] | None = None,
        calendar: Any = None,
        min_trading_days: int = 1,
        max_trading_days: int = 60,
        bar_timeframe: str = "1h",
        max_position_fraction: Callable[[], Decimal | None] | None = None,
    ) -> None:
        self.db = db
        self.market_data = market_data
        self.broker_reader = broker_reader
        self._clock = clock
        self._now = now
        self.logger = logger
        self.subagent_caller = subagent_caller
        self.on_accept = on_accept
        self.calendar = calendar
        self.min_trading_days = min_trading_days
        self.max_trading_days = max_trading_days
        self.bar_timeframe = bar_timeframe
        self.max_position_fraction = max_position_fraction

    def get_now(self) -> datetime:
        """Return current UTC datetime from injected clock or system time."""
        if self._now is not None:
            t = self._now() if callable(self._now) else self._now
        elif self._clock is not None:
            t = self._clock()
        else:
            t = datetime.now(UTC)
        if t.tzinfo is None:
            t = t.replace(tzinfo=UTC)
        return t

    def _now_iso(self) -> str:
        return self.get_now().isoformat().replace("+00:00", "Z")

    def _normalize_role(self, agent_name: str) -> str:
        """Map agent name to canonical role."""
        name = agent_name.lower().strip()
        if name.startswith("ticker:"):
            return "ticker_agent"
        if name in ("pm", "portfolio_manager"):
            return "pm"
        if "market" in name:
            return "market_analyst"
        if "sentiment" in name:
            return "sentiment_analyst"
        if "technical" in name:
            return "technical_analyst"
        if "fundamental" in name:
            return "fundamental_analyst"
        if "risk" in name:
            return "risk_analyst"
        if "subagent" in name:
            return "subagent"

        # Check in DB if registered
        reg = self.db.get_agent(agent_name)
        if reg and reg.get("role"):
            r = reg["role"].lower().strip()
            if r in ("pm", "portfolio_manager"):
                return "pm"
            if "market" in r:
                return "market_analyst"
            if "sentiment" in r:
                return "sentiment_analyst"
            if "technical" in r:
                return "technical_analyst"
            if "fundamental" in r:
                return "fundamental_analyst"
            if "risk" in r:
                return "risk_analyst"
            if "subagent" in r:
                return "subagent"
            return r
        return name

    def _log_tool_call(
        self,
        agent_name: str,
        chat_id: int | None,
        tool_name: str,
        params: dict[str, Any],
        result: Any,
        error: str | None,
        duration_ms: int | None = None,
        cycle_id: int | None = None,
    ) -> None:
        """Log tool invocation to OfficeDB and injected logger."""
        try:
            self.db.log_tool_call(
                agent=agent_name,
                tool=tool_name,
                params=serialize(params),
                result=serialize(result) if result is not None else {},
                error=error,
                chat_id=chat_id,
                ts=self._now_iso(),
                duration_ms=duration_ms,
                cycle_id=cycle_id,
            )
        except Exception as e:
            logger.warning(f"Failed to record tool call in OfficeDB: {e}")

        if self.logger is not None:
            try:
                self.logger(agent_name, chat_id, tool_name, params, result, error)
            except Exception as e:
                logger.warning(f"Injected tool logger failed: {e}")

    def _make_tool(
        self,
        name: str,
        description: str,
        input_model: type[schemas.BaseModel],
        handler: Callable[..., Any],
        agent_name: str,
        chat_id: int | None,
        cycle_id: int | None = None,
    ) -> ToolSpec:
        """Wrap a tool function with logging and error tracking."""
        def wrapped(**kwargs: Any) -> Any:
            started = time.monotonic()
            if getattr(self.db, "event_log", None):
                self.db.event_log.append(
                    "tool.started",
                    f"tool:{agent_name}:{name}",
                    {
                        "agent": agent_name,
                        "tool": name,
                        "chat_id": chat_id,
                        "cycle_id": cycle_id,
                        "params": serialize(kwargs),
                        "ts": self._now_iso(),
                    },
                    actor=agent_name,
                )
            try:
                res = handler(**kwargs)
                dur = int((time.monotonic() - started) * 1000)
                self._log_tool_call(agent_name, chat_id, name, kwargs, res, None,
                                    dur, cycle_id)
                if getattr(self.db, "event_log", None):
                    self.db.event_log.append(
                        "tool.finished",
                        f"tool:{agent_name}:{name}",
                        {
                            "agent": agent_name,
                            "tool": name,
                            "chat_id": chat_id,
                            "cycle_id": cycle_id,
                            "duration_ms": dur,
                            "success": True,
                            "error": None,
                            "ts": self._now_iso(),
                        },
                        actor=agent_name,
                    )
                return res
            except Exception as exc:
                err_msg = str(exc)
                dur = int((time.monotonic() - started) * 1000)
                self._log_tool_call(agent_name, chat_id, name, kwargs, None, err_msg,
                                    dur, cycle_id)
                if getattr(self.db, "event_log", None):
                    self.db.event_log.append(
                        "tool.finished",
                        f"tool:{agent_name}:{name}",
                        {
                            "agent": agent_name,
                            "tool": name,
                            "chat_id": chat_id,
                            "cycle_id": cycle_id,
                            "duration_ms": dur,
                            "success": False,
                            "error": err_msg,
                            "ts": self._now_iso(),
                        },
                        actor=agent_name,
                    )
                raise

        return ToolSpec(
            name=name,
            description=description,
            input_model=input_model,
            fn=wrapped,
        )

    def _get_or_create_ticker_state(self, ticker: str) -> dict[str, Any]:
        """Fetch and deserialise ticker_state or return an empty template."""
        row = self.db.get_ticker_state(ticker)
        if not row or not row.get("state_json"):
            return {
                "ticker": ticker.upper(),
                "analyses": {},
                "suggestions": {},
                "coefficients": {},
                "draft": None,
                "decision": None,
            }
        try:
            return parse_state_json(row)
        except (ValueError, TypeError) as err:
            logger.warning("Ticker state unreadable: %s", err)
            return {
                "ticker": ticker.upper(),
                "analyses": {},
                "suggestions": {},
                "coefficients": {},
                "draft": None,
                "decision": None,
            }

    def tools_for(
        self, agent_name: str, chat_id: int | None = None, cycle_id: int | None = None
    ) -> list[ToolSpec]:
        """Generate list of ToolSpec tailored to the given agent and chat context."""
        role = self._normalize_role(agent_name)
        make_tool = partial(self._make_tool, cycle_id=cycle_id)
        tools: list[ToolSpec] = []
        context = {"role": role, "agent_name": agent_name, "chat_id": chat_id, "cycle_id": cycle_id}
        is_analyst = role in (
            "market_analyst",
            "sentiment_analyst",
            "technical_analyst",
            "fundamental_analyst",
            "risk_analyst",
        )
        add_shared_read_tools(self, tools, make_tool, **context)
        if role != "subagent":
            add_watchlist_tools(self, tools, make_tool, **context)
            add_messaging_tools(self, tools, make_tool, **context)
        if role in ("ticker_agent", "pm"):
            add_trade_history_tools(self, tools, make_tool, **context)
        if role == "ticker_agent":
            add_ticker_agent_tools(self, tools, make_tool, **context)
        if is_analyst:
            add_analyst_tools(self, tools, make_tool, **context)
        if role == "market_analyst":
            add_market_analyst_tools(self, tools, make_tool, **context)
        if role == "sentiment_analyst":
            add_sentiment_analyst_tools(self, tools, make_tool, **context)
        if role == "technical_analyst":
            add_technical_analyst_tools(self, tools, make_tool, **context)
        if role == "fundamental_analyst":
            add_fundamental_analyst_tools(self, tools, make_tool, **context)
        if role == "risk_analyst":
            add_risk_analyst_tools(self, tools, make_tool, **context)
        if role == "pm":
            add_portfolio_manager_tools(self, tools, make_tool, **context)
        return tools
