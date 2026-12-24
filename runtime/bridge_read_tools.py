"""Bridge read tools: portfolio, orders, trades, dossiers, agents, usage, watchlist, prices, inbox, events and briefing."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from tools import bridge_schemas, schemas

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


def to_plain(obj: Any) -> Any:
    """Recursively converts pydantic models and containers into plain JSON-friendly values."""
    if obj is None:
        return None
    if hasattr(obj, "model_dump"):
        return to_plain(obj.model_dump())
    if isinstance(obj, (list, tuple)):
        return [to_plain(x) for x in obj]
    if isinstance(obj, dict):
        return {k: to_plain(v) for k, v in obj.items()}
    return obj


def add_bridge_read_tools(make_tool: Any, read: Any, runtime: Any, tools: Any) -> None:
    """Bridge read tools: portfolio, orders, trades, dossiers, agents, usage, watchlist, prices, inbox, events and briefing."""
    def h_read_portfolio() -> dict[str, Any]:
        p = read.portfolio()
        if not p:
            return {"status": "empty", "equity": 0.0, "cash": 0.0, "positions": []}
        return {
            "account_equity": p.equity,
            "cash": p.cash,
            "unrealized_pnl": p.unrealized_pnl,
            "realized_pnl_today": p.realized_pnl_today,
            "positions_count": len(p.positions),
            "positions": [
                {
                    "ticker": pos.ticker,
                    "qty": pos.qty,
                    "avg_entry": pos.entry_price,
                    "current_price": pos.current_price,
                    "unrealized_pnl": pos.unrealized_pnl,
                    "weight": pos.weight_fraction,
                }
                for pos in p.positions
            ],
        }

    tools.append(
        make_tool(
            "read_portfolio",
            "Read current portfolio equity, cash, unrealized/realized P&L, and open positions.",
            bridge_schemas.EmptyBridgeInput,
            h_read_portfolio,
        )
    )

    def h_read_orders(status: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        orders = read.orders(status=status, limit=limit)
        return [
            {
                "id": o.id,
                "ticker": o.ticker,
                "action": o.action,
                "order_type": o.order_type,
                "qty": o.qty,
                "limit_price": o.limit_price,
                "status": o.status,
                "submitted_at": o.submitted_at,
            }
            for o in orders
        ]

    tools.append(
        make_tool(
            "read_orders",
            "Read the orders AI Fund created, with status filter (e.g. pending_approval, filled, rejected). "
            "Stops, targets and orders placed elsewhere are not here: use read_broker_orders.",
            bridge_schemas.ReadOrdersInput,
            h_read_orders,
        )
    )

    tools.append(
        make_tool(
            "read_broker_orders",
            "Read every order open at the broker now, stops and targets included. "
            "Use it before saying which orders are open.",
            bridge_schemas.EmptyBridgeInput,
            lambda: read.broker_orders(status="open", limit=200),
        )
    )

    def h_read_trades(
        status: str | None = None, ticker: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        trades = read.trades(status=status, ticker=ticker, limit=limit)
        return [
            {
                "id": t.id,
                "ticker": t.ticker,
                "status": t.status,
                "opened_ts": t.opened_ts,
                "closed_ts": t.closed_ts,
                "qty": t.qty,
                "entry_price": t.entry_price,
                "exit_price": t.exit_price,
                "pnl": t.pnl,
                "r_multiple": t.r_multiple,
            }
            for t in trades
        ]

    tools.append(
        make_tool(
            "read_trades",
            "Read trade history and execution logs with optional status and ticker filter.",
            bridge_schemas.ReadTradesInput,
            h_read_trades,
        )
    )

    def h_read_performance() -> dict[str, Any]:
        return {
            "portfolio": to_plain(read.portfolio()),
            "risk_limits": read.risk_limits(),
        }

    tools.append(
        make_tool(
            "read_performance",
            "Read portfolio performance summary and risk limit utilization.",
            bridge_schemas.EmptyBridgeInput,
            h_read_performance,
        )
    )

    def h_read_risk_limits() -> dict[str, Any]:
        return {
            "active": read.risk_limits(),
            "versions": read.risk_limits_history(limit=5),
        }

    tools.append(
        make_tool(
            "read_risk_limits",
            "Read active risk limits and recent risk limit revision history.",
            bridge_schemas.EmptyBridgeInput,
            h_read_risk_limits,
        )
    )

    def h_read_dossier(ticker: str) -> dict[str, Any]:
        sym = ticker.upper().strip()
        dos = read.dossier(sym)
        return dos if dos else {"ticker": sym, "status": "no_dossier_found"}

    tools.append(
        make_tool(
            "read_dossier",
            "Read senior colleague research dossier and notes for a specific ticker.",
            schemas.ReadStateInput,
            h_read_dossier,
        )
    )

    def h_read_proposals(
        status: str | None = "pending", ticker: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        return read.proposals(status=status, ticker=ticker, limit=limit)

    tools.append(
        make_tool(
            "read_proposals",
            "Read proposals submitted by ticker desks with optional status and ticker filter.",
            schemas.ReadProposalsInput,
            h_read_proposals,
        )
    )

    def h_read_agents() -> list[dict[str, Any]]:
        return read.agents()

    tools.append(
        make_tool(
            "read_agents",
            "Read list of office agents, their status (working, waiting, idle), current tasks and daily costs.",
            bridge_schemas.EmptyBridgeInput,
            h_read_agents,
        )
    )

    def h_read_agent_chat(agent: str, topic: str, limit: int = 50) -> list[dict[str, Any]]:
        msgs = read.chat(agent=agent.strip(), topic=topic.strip(), limit=limit)
        return [
            {
                "id": m.id,
                "author": m.author,
                "kind": m.kind,
                "text": m.text[:500],
                "ts": m.ts,
            }
            for m in msgs
        ]

    tools.append(
        make_tool(
            "read_agent_chat",
            "Read paginated message history from any specialist agent's chat topic.",
            bridge_schemas.ReadAgentChatInput,
            h_read_agent_chat,
        )
    )

    def h_read_tool_calls(
        agent: str | None = None, cycle_id: int | None = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        return read.tool_calls(agent=agent, cycle=cycle_id, limit=limit)

    tools.append(
        make_tool(
            "read_tool_calls",
            "Read recent tool invocations and outcomes by agent or cycle.",
            bridge_schemas.ReadToolCallsInput,
            h_read_tool_calls,
        )
    )

    def h_read_usage(
        agent: str | None = None, from_ts: str | None = None, to_ts: str | None = None
    ) -> list[dict[str, Any]]:
        return read.usage(agent=agent, from_ts=from_ts, to_ts=to_ts)

    tools.append(
        make_tool(
            "read_usage",
            "Read LLM call token usage, costs and call counts per agent.",
            bridge_schemas.ReadUsageInput,
            h_read_usage,
        )
    )

    def h_read_watchlist() -> list[dict[str, Any]]:
        return [w.model_dump() for w in read.watchlist()]

    tools.append(
        make_tool(
            "read_watchlist",
            "Read the current active watchlist tickers, authors, notes and addition timestamps.",
            bridge_schemas.EmptyBridgeInput,
            h_read_watchlist,
        )
    )

    def h_read_annotations(ticker: str, include_struck: bool = False) -> list[dict[str, Any]]:
        return read.annotations(ticker=ticker.upper().strip(), include_struck=include_struck)

    tools.append(
        make_tool(
            "read_annotations",
            "Read chart annotations and drawings for a ticker.",
            bridge_schemas.ReadAnnotationsInput,
            h_read_annotations,
        )
    )

    def h_read_prices_ohlcv(
        ticker: str, interval: str = "1h", limit: int = 24
    ) -> list[dict[str, Any]]:
        return runtime.office.get_env().market_data.ohlcv(
            ticker.upper().strip(), interval=interval, limit=limit
        )

    tools.append(
        make_tool(
            "read_prices_ohlcv",
            "Read recent OHLCV market price bars for a ticker.",
            schemas.OHLCVInput,
            h_read_prices_ohlcv,
        )
    )

    def h_read_indicators(ticker: str, timeframe: str = "1h") -> dict[str, Any]:
        return runtime.office.get_env().indicators(ticker.upper().strip(), timeframe=timeframe)

    tools.append(
        make_tool(
            "read_indicators",
            "Calculate technical indicators (SMA, EMA, RSI, ATR) for a ticker.",
            schemas.IndicatorsInput,
            h_read_indicators,
        )
    )

    def h_read_inbox() -> list[dict[str, Any]]:
        return [i.model_dump() for i in read.inbox(unread_only=False, limit=50)]

    tools.append(
        make_tool(
            "read_inbox",
            "Read inbox alerts, notifications, and persistent system errors.",
            bridge_schemas.EmptyBridgeInput,
            h_read_inbox,
        )
    )

    def h_read_events(limit: int = 50, since_id: int | None = None) -> list[dict[str, Any]]:
        events = runtime.event_log.since(since_id or 0, limit=limit)
        return [
            {
                "id": e.id,
                "type": e.type,
                "subject": e.subject,
                "actor": e.actor,
                "ts": e.ts,
                "payload": e.payload,
            }
            for e in events
        ]

    tools.append(
        make_tool(
            "read_events",
            "Read recent SSE events log (audit trail) across the office.",
            bridge_schemas.ReadEventsInput,
            h_read_events,
        )
    )

    def h_read_briefing(since: str | None = None) -> dict[str, Any]:
        return read.briefing(since=since)

    tools.append(
        make_tool(
            "read_briefing",
            "Read the home briefing summary and key office updates since a timestamp.",
            bridge_schemas.ReadBriefingInput,
            h_read_briefing,
        )
    )

