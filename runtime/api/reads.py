"""GET /v1/health and /v1/read/*: the read model over HTTP, specific routes before the generic one."""

from __future__ import annotations

import logging
from datetime import date, datetime
from typing import TYPE_CHECKING, Any, Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request

from execution.trade_exits import ExitReason

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


def register_read_routes(app: FastAPI, _resolve_runtime: Any, verify_auth: Any) -> tuple[Any, ...]:
    """GET /v1/health and /v1/read/*: the read model over HTTP, specific routes before the generic one."""
    @app.get("/v1/health", dependencies=[Depends(verify_auth)])
    def get_health(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.health().model_dump()

    @app.get("/v1/read/equity_history", dependencies=[Depends(verify_auth)])
    def get_equity_history(
        request: Request,
        from_ts: str | None = Query(default=None, alias="from"),
        to_ts: str | None = Query(default=None, alias="to"),
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.equity_history(from_ts=from_ts, to_ts=to_ts)

    @app.get("/v1/read/portfolio_summary", dependencies=[Depends(verify_auth)])
    def get_portfolio_summary(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.portfolio_summary()

    @app.get("/v1/read/positions", dependencies=[Depends(verify_auth)])
    def get_positions(request: Request) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.positions()

    @app.get("/v1/read/allocation", dependencies=[Depends(verify_auth)])
    def get_allocation(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.allocation()

    @app.get("/v1/read/performance", dependencies=[Depends(verify_auth)])
    def get_performance(
        request: Request, period: str = "1M", benchmark: str | None = "SPY"
    ) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        try:
            return rt.read.performance(period=period, benchmark=benchmark or None)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/v1/read/attribution", dependencies=[Depends(verify_auth)])
    def get_attribution(request: Request, period: str = "1M") -> dict[str, Any]:
        rt = _resolve_runtime(request)
        try:
            return rt.read.attribution(period=period)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/v1/read/risk_limits", dependencies=[Depends(verify_auth)])
    def get_risk_limits(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.risk_limits()

    @app.get("/v1/read/risk_limits_history", dependencies=[Depends(verify_auth)])
    def get_risk_limits_history(
        request: Request, limit: int = Query(default=50, ge=1, le=500)
    ) -> list[dict]:
        rt = _resolve_runtime(request)
        return rt.read.risk_limits_history(limit=limit)

    @app.get("/v1/read/risk_gate_rules", dependencies=[Depends(verify_auth)])
    def get_risk_gate_rules(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.risk_gate_rules()

    @app.get("/v1/read/broker_orders", dependencies=[Depends(verify_auth)])
    def get_broker_orders(
        request: Request,
        limit: int = Query(default=50, ge=1, le=500),
        status: Literal["all", "open"] = "all",
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.broker_orders(limit=limit, status=status)

    @app.get("/v1/read/extractors", dependencies=[Depends(verify_auth)])
    def get_extractors(request: Request) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.extractors()

    @app.get("/v1/read/settings", dependencies=[Depends(verify_auth)])
    def get_settings(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.settings()

    @app.get("/v1/read/settings_history", dependencies=[Depends(verify_auth)])
    def get_settings_history(
        request: Request, limit: int = Query(default=50, ge=1, le=500)
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.settings_history(limit=limit)

    @app.get("/v1/read/agent_configs", dependencies=[Depends(verify_auth)])
    def get_agent_configs(request: Request) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.agent_configs()

    @app.get("/v1/read/prompt", dependencies=[Depends(verify_auth)])
    def get_prompt(request: Request, agent: str) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.prompt(agent)

    @app.get("/v1/read/prompt_history", dependencies=[Depends(verify_auth)])
    def get_prompt_history(
        request: Request, agent: str, limit: int = Query(default=50, ge=1, le=500)
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.prompt_history(agent=agent, limit=limit)

    @app.get("/v1/read/secrets", dependencies=[Depends(verify_auth)])
    def get_secrets(request: Request) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.secrets()

    @app.get("/v1/read/runtime_health", dependencies=[Depends(verify_auth)])
    def get_runtime_health(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.runtime_health()

    @app.get("/v1/read/backups", dependencies=[Depends(verify_auth)])
    def get_backups(request: Request) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.backups()

    @app.get("/v1/read/tool_calls", dependencies=[Depends(verify_auth)])
    def get_tool_calls(
        request: Request,
        agent: str | None = None,
        cycle: int | None = Query(default=None, ge=1),
        after: int | None = Query(default=None, ge=0),
        limit: int = Query(default=100, ge=1, le=1000),
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.tool_calls(agent=agent, cycle=cycle, after=after, limit=limit)

    @app.get("/v1/read/usage", dependencies=[Depends(verify_auth)])
    def get_usage(
        request: Request,
        agent: str | None = None,
        from_ts: datetime | None = Query(default=None, alias="from"),  # noqa: B008
        to_ts: datetime | None = Query(default=None, alias="to"),  # noqa: B008
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        if (from_ts and from_ts.tzinfo is None) or (to_ts and to_ts.tzinfo is None):
            raise HTTPException(status_code=422, detail="Dates must include a timezone")
        if from_ts and to_ts and from_ts > to_ts:
            raise HTTPException(status_code=422, detail="from must precede to")
        return rt.read.usage(agent, from_ts, to_ts)

    @app.get("/v1/read/annotations", dependencies=[Depends(verify_auth)])
    def get_annotations(
        request: Request, ticker: str, include_struck: bool = False
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        return rt.read.annotations(ticker, include_struck)

    @app.get("/v1/read/closed_trades", dependencies=[Depends(verify_auth)])
    def get_closed_trades(
        request: Request,
        ticker: str | None = None,
        exit_reason: ExitReason | None = None,
        result: Literal["win", "loss"] | None = None,
        closed_from: date | None = None,
        closed_to: date | None = None,
        limit: int = Query(default=12, ge=1, le=500),
    ) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.closed_trades(
            result=result, limit=limit, ticker=ticker, exit_reason=exit_reason, closed_from=closed_from, closed_to=closed_to
        )

    @app.get("/v1/read/{name}", dependencies=[Depends(verify_auth)])
    def execute_read(request: Request, name: str) -> Any:
        rt = _resolve_runtime(request)
        q = request.query_params
        norm = name.lower().replace("-", "_")

        if norm == "agents":
            return rt.read.agents()
        if norm == "chat_topics":
            agent = q.get("agent", "").strip()
            if not agent:
                raise HTTPException(status_code=422, detail="agent is required")
            return rt.read.chat_topics(agent)
        if norm == "health":
            return rt.read.health().model_dump()
        elif norm == "portfolio":
            p = rt.read.portfolio()
            return p.model_dump() if p else None
        elif norm == "orders":
            status = q.get("status")
            limit = int(q.get("limit", 50))
            orders = rt.read.orders(status=status, limit=limit, ticker=q.get("ticker"))
            return [o.model_dump() for o in orders]
        elif norm == "order":
            order_id = int(q.get("id") or q.get("order_id", 0))
            ord_obj = rt.read.order(order_id)
            if not ord_obj:
                raise HTTPException(status_code=404, detail="Order not found")
            return ord_obj.model_dump()
        elif norm == "trades":
            status = q.get("status")
            ticker = q.get("ticker")
            limit = int(q.get("limit", 50))
            return [
                t.model_dump()
                for t in rt.read.trades(status=status, ticker=ticker, limit=limit)
            ]
        elif norm == "trade_reviews":
            reviewed = rt.read.trade_reviews(int(q.get("trade_id", 0)))
            if reviewed is None:
                raise HTTPException(status_code=404, detail="Closed trade not found")
            return reviewed
        elif norm == "cycles":
            ticker = q.get("ticker")
            status = q.get("status")
            limit = int(q.get("limit", 50))
            return [
                c.model_dump()
                for c in rt.read.cycles(ticker=ticker, status=status, limit=limit)
            ]
        elif norm == "cycle":
            cycle_id = int(q.get("id") or q.get("cycle_id", 0))
            c_obj = rt.read.cycle(cycle_id)
            if not c_obj:
                raise HTTPException(status_code=404, detail="Cycle not found")
            return c_obj.model_dump()
        elif norm == "analysis_map":
            analysis = rt.read.analysis_map(int(q.get("id", 0)))
            if analysis is None:
                raise HTTPException(status_code=404, detail="Analysis not found")
            return analysis
        elif norm == "chat":
            agent = q.get("agent", "")
            topic = q.get("topic", "")
            limit = int(q.get("limit", 50))
            return [
                m.model_dump() for m in rt.read.chat(agent=agent, topic=topic, limit=limit)
            ]
        elif norm == "proposals":
            return rt.read.proposals(q.get("status"), q.get("ticker"), int(q.get("limit", 50)))
        elif norm == "dossiers":
            return rt.read.dossiers(int(q.get("limit", 50)))
        elif norm in ("dossier", "dossier_history"):
            ticker = q.get("ticker", "").strip()
            if not ticker:
                raise HTTPException(status_code=422, detail="ticker is required")
            if norm == "dossier_history":
                return rt.read.dossier_history(ticker, int(q.get("limit", 50)))
            version = q.get("version")
            dossier = (
                rt.read.dossier_version(ticker, int(version))
                if version
                else rt.read.dossier(ticker)
            )
            if dossier is None:
                raise HTTPException(status_code=404, detail="Dossier not found")
            return dossier
        elif norm == "ticker_state":
            ticker = q.get("ticker", "")
            state = rt.read.ticker_state(ticker)
            return state or {}
        elif norm == "watchlist":
            return [w.model_dump() for w in rt.read.watchlist()]
        elif norm == "watchlist_activity":
            return rt.read.watchlist_activity(int(q.get("limit", 50)))
        elif norm == "inbox":
            unread_only = q.get("unread_only", "false").lower() in ("true", "1")
            limit = int(q.get("limit", 50))
            return [
                i.model_dump() for i in rt.read.inbox(unread_only=unread_only, limit=limit)
            ]
        elif norm == "scheduled_tasks":
            status = q.get("status")
            limit = int(q.get("limit", 50))
            return [
                t.model_dump() for t in rt.read.scheduled_tasks(status=status, limit=limit)
            ]
        elif norm == "timeline":
            return rt.read.timeline(q.get("ticker"), q.get("agent"), int(q.get("limit", 100)))
        elif norm == "news":
            return rt.read.news_items(
                ticker=q.get("ticker"),
                theme=q.get("theme"),
                source_id=int(q.get("source_id")) if q.get("source_id") else None,
                provider=q.get("provider"),
                scope=q.get("scope", "all"),
                q=q.get("q"),
                before=q.get("before"),
                limit=int(q.get("limit", 50)),
            )
        elif norm == "news_item":
            nid = int(q.get("id") or 0)
            item = rt.read.news_item_detail(nid)
            if not item:
                raise HTTPException(status_code=404, detail="News item not found")
            return item
        elif norm == "news_sources":
            return rt.read.news_sources_list()
        elif norm == "calendar":
            return rt.read.calendar_events(
                from_ts=q.get("from"),
                to_ts=q.get("to"),
                kind=q.get("kind"),
            )
        elif norm == "bridge_conversations":
            limit = int(q.get("limit", 50))
            query_text = q.get("q")
            archived_param = q.get("archived")
            archived = (
                None
                if archived_param is None
                or archived_param == ""
                or str(archived_param).lower() in ("all", "any", "none")
                else (str(archived_param).lower() in ("true", "1"))
            )
            return rt.read.bridge_conversations(limit=limit, q=query_text, archived=archived)
        elif norm == "bridge_conversation":
            conv_id_str = q.get("id") or q.get("conversation_id")
            if not conv_id_str:
                raise HTTPException(status_code=422, detail="id is required")
            limit = int(q.get("limit", 100))
            before = int(q.get("before")) if q.get("before") else None
            conv = rt.read.bridge_conversation(id=int(conv_id_str), limit=limit, before=before)
            if conv is None:
                raise HTTPException(status_code=404, detail="Bridge conversation not found")
            return conv
        elif norm == "bridge_actions":
            status = q.get("status")
            conv_id = int(q.get("conversation_id")) if q.get("conversation_id") else None
            limit = int(q.get("limit", 50))
            return rt.read.bridge_actions(status=status, conversation_id=conv_id, limit=limit)
        elif norm == "briefing":
            since = q.get("since")
            read_only = getattr(request.state, "read_only", False)
            return rt.read.briefing(since=since, write_summary=not read_only)
        elif norm == "data_catalog":
            return rt.read.data_catalog()
        else:
            raise HTTPException(status_code=404, detail=f"Read endpoint '{name}' not found")

    return execute_read, get_agent_configs, get_allocation, get_annotations, get_attribution, get_backups, get_broker_orders, get_closed_trades, get_equity_history, get_extractors, get_health, get_performance, get_portfolio_summary, get_positions, get_prompt, get_prompt_history, get_risk_gate_rules, get_risk_limits, get_risk_limits_history, get_runtime_health, get_secrets, get_settings, get_settings_history, get_tool_calls, get_usage
