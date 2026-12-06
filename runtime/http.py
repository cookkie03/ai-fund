"""FastAPI application exposing Command, Read, and Event ports over HTTP and SSE."""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import re
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import ValidationError

from analysis.indicators import (
    average_true_range,
    exponential_moving_average,
    moving_average_convergence_divergence,
    pivot_points,
    relative_strength_index,
    simple_moving_average,
)
from runtime.commands import (
    AddDossierNote,
    AddNewsSource,
    AddWatchlist,
    ApproveOrder,
    BackupDB,
    BridgeActionDecide,
    BridgeArchiveConversation,
    BridgeRenameConversation,
    BridgeSay,
    BridgeStop,
    ClearSecret,
    ClosePosition,
    DecideProposal,
    EnqueueTask,
    ForwardNews,
    Halt,
    IngestAlert,
    MarkBriefingSeen,
    MarkInboxRead,
    ModifyExit,
    ReconcileBroker,
    RefreshData,
    RefreshNews,
    RejectOrder,
    RemoveNewsSource,
    RemoveWatchlist,
    RestorePrompt,
    RestoreSettings,
    Resume,
    Say,
    SetNewsSourceEnabled,
    SetSecret,
    StrikeAnnotation,
    TestConnection,
    UpdatePrompt,
    UpdateRiskLimits,
    UpdateSettings,
    UpsertAnnotation,
)
from storage.auth import (
    SESSION_COOKIE_NAME,
    SESSION_TTL_SECONDS,
    AuthStore,
    clear_login_failures,
    ensure_internal_token,
    handle_reset_password,
    login_attempts_allowed,
    read_internal_token,
    record_login_failure,
)

if TYPE_CHECKING:
    from runtime.core import Runtime
    from runtime.events import Event

logger = logging.getLogger(__name__)

_COMMAND_MAP = {
    "enqueue_task": EnqueueTask,
    "say": Say,
    "upsert_annotation": UpsertAnnotation,
    "strike_annotation": StrikeAnnotation,
    "add_dossier_note": AddDossierNote,
    "add_watchlist": AddWatchlist,
    "decide_proposal": DecideProposal,
    "remove_watchlist": RemoveWatchlist,
    "approve_order": ApproveOrder,
    "update_risk_limits": UpdateRiskLimits,
    "close_position": ClosePosition,
    "modify_exit": ModifyExit,
    "reject_order": RejectOrder,
    "halt": Halt,
    "resume": Resume,
    "reconcile_broker": ReconcileBroker,
    "refresh_data": RefreshData,
    "mark_inbox_read": MarkInboxRead,
    "ingest_alert": IngestAlert,
    "update_settings": UpdateSettings,
    "restore_settings": RestoreSettings,
    "update_prompt": UpdatePrompt,
    "restore_prompt": RestorePrompt,
    "set_secret": SetSecret,
    "clear_secret": ClearSecret,
    "test_connection": TestConnection,
    "backup_db": BackupDB,
    "forward_news": ForwardNews,
    "add_news_source": AddNewsSource,
    "set_news_source_enabled": SetNewsSourceEnabled,
    "remove_news_source": RemoveNewsSource,
    "refresh_news": RefreshNews,
    "bridge_say": BridgeSay,
    "bridge_rename_conversation": BridgeRenameConversation,
    "bridge_archive_conversation": BridgeArchiveConversation,
    "bridge_stop": BridgeStop,
    "bridge_action_decide": BridgeActionDecide,
    "mark_briefing_seen": MarkBriefingSeen,
}


def create_app(
    runtime: Runtime,
    token: str | None = None,
    host: str = "127.0.0.1",
    data_dir: str | Path | None = None,
    frontend_dir: Path | None = None,
) -> FastAPI:
    """Create configured FastAPI application exposing Command, Read, and Event ports.

    Auth: all ``/v1/*`` routes (except ``/v1/auth/*``) require a valid session
    cookie or the internal Bearer token.  ``/healthz`` is unauthenticated for
    the Docker healthcheck.  The internal token is generated at first start and
    stored at ``<data_dir>/internal-token`` (0600); the CLI reads it when
    ``TRADING_AGENT_API_TOKEN`` is not set.
    """

    from storage.auth import data_dir as _data_dir

    dd = Path(data_dir) if data_dir else _data_dir()

    # Reset-password flow: a ``reset-password`` file in the data dir wipes the
    # password and all sessions so the browser goes back to setup.
    handle_reset_password(dd)

    # Auth store: users + sessions in <data_dir>/control.db.
    auth_store = AuthStore(dd / "control.db")

    # Internal Bearer token for the CLI: generated at first start, 0600.
    if token is None:
        token = read_internal_token(dd)
    if token is None:
        token = ensure_internal_token(dd)

    app = FastAPI(title="Trading Agent Runtime API", version="0.1.0")

    # ------------------------------------------------------------------
    # Auth dependencies
    # ------------------------------------------------------------------

    async def verify_auth(request: Request) -> None:
        """Require a valid session cookie or the internal Bearer token."""
        # Bearer token (internal CLI token)
        auth = request.headers.get("Authorization")
        if auth and auth.startswith("Bearer "):
            provided = auth.removeprefix("Bearer ").strip()
            if hmac.compare_digest(provided, token):
                return

        # Session cookie (sliding expiry extended by validate_session)
        session_id = request.cookies.get(SESSION_COOKIE_NAME)
        if session_id and auth_store.validate_session(session_id):
            request.state.session_id = session_id
            request.state.authenticated = True
            return

        raise HTTPException(status_code=401, detail="Authentication required")

    @app.middleware("http")
    async def session_cookie_middleware(request: Request, call_next):
        response = await call_next(request)
        session_id = getattr(request.state, "session_id", None)
        if session_id:
            secure = request.headers.get("x-forwarded-proto") == "https"
            response.set_cookie(
                SESSION_COOKIE_NAME,
                session_id,
                httponly=True,
                samesite="strict",
                secure=secure,
                path="/",
                max_age=SESSION_TTL_SECONDS,
            )
        if getattr(request.state, "clear_session", False):
            response.delete_cookie(SESSION_COOKIE_NAME, path="/")
        return response

    # ------------------------------------------------------------------
    # Unauthenticated endpoints
    # ------------------------------------------------------------------

    @app.get("/healthz")
    def get_healthz() -> dict[str, str]:
        return {"ok": "true"}

    @app.get("/v1/health", dependencies=[Depends(verify_auth)])
    def get_health() -> dict[str, Any]:
        return runtime.read.health().model_dump()

    @app.get("/v1/auth/status")
    def auth_status(request: Request) -> dict[str, Any]:
        session_id = request.cookies.get(SESSION_COOKIE_NAME)
        authenticated = bool(
            session_id and auth_store.validate_session(session_id)
        )
        return {
            "setup_required": not auth_store.has_password(),
            "authenticated": authenticated,
        }

    @app.post("/v1/auth/setup")
    def auth_setup(request: Request, payload: dict[str, Any]) -> dict[str, Any]:
        if auth_store.has_password():
            raise HTTPException(status_code=409, detail="Password already set")
        password = str(payload.get("password", ""))
        if len(password) < 10:
            raise HTTPException(
                status_code=422, detail="Password must be at least 10 characters"
            )
        auth_store.create_password(password)
        # Log in automatically after setup.
        user_id = auth_store.get_user_id()
        if user_id is not None:
            session_id = auth_store.create_session(user_id)
            request.state.session_id = session_id
            request.state.authenticated = True
        return {"ok": True}

    @app.post("/v1/auth/login")
    def auth_login(request: Request, payload: dict[str, Any]) -> dict[str, Any]:
        client_ip = request.client.host if request.client else "unknown"
        if not login_attempts_allowed(client_ip):
            raise HTTPException(status_code=429, detail="Too many login attempts")
        password = str(payload.get("password", ""))
        if not auth_store.verify_password(password):
            record_login_failure(client_ip)
            raise HTTPException(status_code=401, detail="Invalid password")
        clear_login_failures(client_ip)
        user_id = auth_store.get_user_id()
        if user_id is None:
            raise HTTPException(status_code=409, detail="No user configured")
        session_id = auth_store.create_session(user_id)
        request.state.session_id = session_id
        request.state.authenticated = True
        return {"ok": True}

    @app.post("/v1/auth/logout")
    def auth_logout(request: Request) -> dict[str, Any]:
        session_id = request.cookies.get(SESSION_COOKIE_NAME)
        if session_id:
            auth_store.delete_session(session_id)
        request.state.session_id = None
        request.state.authenticated = False
        request.state.clear_session = True
        return {"ok": True}

    @app.post("/v1/commands/{name}", dependencies=[Depends(verify_auth)])
    async def execute_command(name: str, request: Request) -> Response:
        normalized_name = name.lower().replace("-", "_")
        cmd_cls = _COMMAND_MAP.get(normalized_name)
        if not cmd_cls:
            raise HTTPException(status_code=404, detail=f"Command '{name}' not found")

        try:
            body = await request.json() if await request.body() else {}
            cmd = cmd_cls.model_validate(body)
        except ValidationError as val_err:
            raise HTTPException(status_code=422, detail=val_err.errors(include_input=False, include_context=False)) from val_err
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        command_id = request.headers.get("Idempotency-Key")
        actor = request.headers.get("X-Actor", "client")
        if isinstance(cmd, (AddDossierNote, DecideProposal)) and (
            not command_id
            or not command_id.strip()
            or not request.headers.get("X-Actor", "").strip()
        ):
            raise HTTPException(status_code=422, detail="Idempotency-Key and X-Actor are required")

        res = await asyncio.to_thread(runtime.execute, cmd, actor, command_id)

        if isinstance(cmd, RefreshData):
            return JSONResponse(status_code=202, content=res.model_dump())
        return JSONResponse(status_code=200, content=res.model_dump())

    @app.get("/v1/read/bars", dependencies=[Depends(verify_auth)])
    def get_bars(
        ticker: str,
        timeframe: str | None = None,
        start: datetime | None = None,
        end: datetime | None = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        timeframe = (
            timeframe if timeframe is not None else runtime.office.settings.market.bar_timeframe
        )
        if not ticker.strip() or not timeframe.strip() or limit < 1 or limit > 10000:
            raise HTTPException(status_code=422, detail="Invalid ticker, timeframe or limit")
        if (start and start.tzinfo is None) or (end and end.tzinfo is None):
            raise HTTPException(status_code=422, detail="Dates must include a timezone")
        if start and end and start > end:
            raise HTTPException(status_code=422, detail="start must precede end")
        rows = runtime.office.get_env().market_data.ohlcv(
            ticker.strip().upper(), interval=timeframe, limit=0
        )
        bars = []
        for row in rows:
            ts = datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=UTC)
            if (start and ts < start) or (end and ts > end):
                continue
            bars.append(
                {
                    "time": int(ts.timestamp()),
                    "open": row["o"],
                    "high": row["h"],
                    "low": row["l"],
                    "close": row["c"],
                    "volume": row["v"],
                }
            )
        return sorted(bars, key=lambda bar: bar["time"])[-limit:]

    @app.get("/v1/read/indicators", dependencies=[Depends(verify_auth)])
    def get_indicators(
        ticker: str,
        names: str = "ema20,rsi14,atr14",
        timeframe: str | None = None,
        limit: int = 100,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> dict[str, Any]:
        timeframe = (
            timeframe if timeframe is not None else runtime.office.settings.market.bar_timeframe
        )
        selected = get_bars(ticker=ticker, timeframe=timeframe, start=start, end=end, limit=limit)
        bars = get_bars(ticker=ticker, timeframe=timeframe, end=end, limit=10000)
        highs = [Decimal(str(b["high"])) for b in bars]
        lows = [Decimal(str(b["low"])) for b in bars]
        closes = [Decimal(str(b["close"])) for b in bars]
        series = [b["time"] for b in bars]
        out: dict[str, list[float | None]] = {}
        for raw in names.split(","):
            name = raw.strip().lower()
            if not name:
                continue
            match = re.fullmatch(r"(ema|sma|rsi|atr)(\d+)", name)
            if match and not 1 <= int(match.group(2)) <= 10000:
                raise HTTPException(status_code=422, detail="Invalid indicator window")
            if m := re.match(r"^ema(\d+)$", name):
                w = int(m.group(1))
                vals = exponential_moving_average(closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif m := re.match(r"^rsi(\d+)$", name):
                w = int(m.group(1))
                vals = relative_strength_index(closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif m := re.match(r"^atr(\d+)$", name):
                w = int(m.group(1))
                vals = average_true_range(highs, lows, closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif m := re.match(r"^sma(\d+)$", name):
                w = int(m.group(1))
                vals = simple_moving_average(closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif name == "macd":
                if len(closes) >= 26:
                    line, sig, hist = moving_average_convergence_divergence(closes)
                    pad_line = [None] * (len(closes) - len(line))
                    pad_sig = [None] * (len(closes) - len(sig))
                    pad_hist = [None] * (len(closes) - len(hist))
                    out["macd_line"] = pad_line + [float(v) for v in line]
                    out["macd_signal"] = pad_sig + [float(v) for v in sig]
                    out["macd_hist"] = pad_hist + [float(v) for v in hist]
                else:
                    out["macd_line"] = [None] * len(closes)
                    out["macd_signal"] = [None] * len(closes)
                    out["macd_hist"] = [None] * len(closes)
            elif name == "pivot":
                if highs and lows and closes:
                    pts = pivot_points(highs, lows, closes)
                    out["pivot_p"] = [float(p[0]) for p in pts]
                    out["pivot_s1"] = [float(p[1]) for p in pts]
                    out["pivot_s2"] = [float(p[2]) for p in pts]
                    out["pivot_r1"] = [float(p[3]) for p in pts]
                    out["pivot_r2"] = [float(p[4]) for p in pts]
                else:
                    for k in ("pivot_p", "pivot_s1", "pivot_s2", "pivot_r1", "pivot_r2"):
                        out[k] = [None] * len(closes)
            else:
                raise HTTPException(status_code=422, detail=f"Indicator '{name}' unsupported")
        selected_times = {bar["time"] for bar in selected}
        indexes = [i for i, ts in enumerate(series) if ts in selected_times]
        return {
            "ticker": ticker.strip().upper(),
            "timeframe": timeframe,
            "series": [series[i] for i in indexes],
            "indicators": {name: [values[i] for i in indexes] for name, values in out.items()},
        }

    @app.get("/v1/read/equity_history", dependencies=[Depends(verify_auth)])
    def get_equity_history(
        from_ts: str | None = Query(default=None, alias="from"),
        to_ts: str | None = Query(default=None, alias="to"),
    ) -> list[dict[str, Any]]:
        return runtime.read.equity_history(from_ts=from_ts, to_ts=to_ts)

    @app.get("/v1/read/portfolio_summary", dependencies=[Depends(verify_auth)])
    def get_portfolio_summary() -> dict[str, Any]:
        return runtime.read.portfolio_summary()

    @app.get("/v1/read/positions", dependencies=[Depends(verify_auth)])
    def get_positions() -> list[dict[str, Any]]:
        return runtime.read.positions()

    @app.get("/v1/read/allocation", dependencies=[Depends(verify_auth)])
    def get_allocation() -> dict[str, Any]:
        return runtime.read.allocation()

    @app.get("/v1/read/performance", dependencies=[Depends(verify_auth)])
    def get_performance(period: str = "1M", benchmark: str | None = "SPY") -> dict[str, Any]:
        try:
            return runtime.read.performance(period=period, benchmark=benchmark or None)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/v1/read/attribution", dependencies=[Depends(verify_auth)])
    def get_attribution(period: str = "1M") -> dict[str, Any]:
        try:
            return runtime.read.attribution(period=period)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/v1/read/risk_limits", dependencies=[Depends(verify_auth)])
    def get_risk_limits() -> dict[str, Any]:
        return runtime.read.risk_limits()

    @app.get("/v1/read/risk_limits_history", dependencies=[Depends(verify_auth)])
    def get_risk_limits_history(limit: int = Query(default=50, ge=1, le=500)) -> list[dict]:
        return runtime.read.risk_limits_history(limit=limit)

    @app.get("/v1/read/risk_gate_rules", dependencies=[Depends(verify_auth)])
    def get_risk_gate_rules() -> dict[str, Any]:
        return runtime.read.risk_gate_rules()

    @app.get("/v1/read/settings", dependencies=[Depends(verify_auth)])
    def get_settings() -> dict[str, Any]:
        return runtime.read.settings()

    @app.get("/v1/read/settings_history", dependencies=[Depends(verify_auth)])
    def get_settings_history(limit: int = Query(default=50, ge=1, le=500)) -> list[dict[str, Any]]:
        return runtime.read.settings_history(limit=limit)

    @app.get("/v1/read/agent_configs", dependencies=[Depends(verify_auth)])
    def get_agent_configs() -> list[dict[str, Any]]:
        return runtime.read.agent_configs()

    @app.get("/v1/read/prompt", dependencies=[Depends(verify_auth)])
    def get_prompt(agent: str) -> dict[str, Any]:
        return runtime.read.prompt(agent)

    @app.get("/v1/read/prompt_history", dependencies=[Depends(verify_auth)])
    def get_prompt_history(agent: str, limit: int = Query(default=50, ge=1, le=500)) -> list[dict[str, Any]]:
        return runtime.read.prompt_history(agent=agent, limit=limit)

    @app.get("/v1/read/secrets", dependencies=[Depends(verify_auth)])
    def get_secrets() -> list[dict[str, Any]]:
        return runtime.read.secrets()

    @app.get("/v1/read/runtime_health", dependencies=[Depends(verify_auth)])
    def get_runtime_health() -> dict[str, Any]:
        return runtime.read.runtime_health()

    @app.get("/v1/read/backups", dependencies=[Depends(verify_auth)])
    def get_backups() -> list[dict[str, Any]]:
        return runtime.read.backups()

    @app.get("/v1/read/tool_calls", dependencies=[Depends(verify_auth)])
    def get_tool_calls(
        agent: str | None = None,
        cycle: int | None = Query(default=None, ge=1),
        after: int = Query(default=0, ge=0),
        limit: int = Query(default=100, ge=1, le=1000),
    ) -> list[dict[str, Any]]:
        return runtime.read.tool_calls(agent=agent, cycle=cycle, after=after, limit=limit)

    @app.get("/v1/read/usage", dependencies=[Depends(verify_auth)])
    def get_usage(
        agent: str | None = None,
        from_ts: datetime | None = Query(default=None, alias="from"),  # noqa: B008
        to_ts: datetime | None = Query(default=None, alias="to"),  # noqa: B008
    ) -> list[dict[str, Any]]:
        if (from_ts and from_ts.tzinfo is None) or (to_ts and to_ts.tzinfo is None):
            raise HTTPException(status_code=422, detail="Dates must include a timezone")
        if from_ts and to_ts and from_ts > to_ts:
            raise HTTPException(status_code=422, detail="from must precede to")
        return runtime.read.usage(agent, from_ts, to_ts)

    @app.get("/v1/read/annotations", dependencies=[Depends(verify_auth)])
    def get_annotations(ticker: str, include_struck: bool = False) -> list[dict[str, Any]]:
        return runtime.read.annotations(ticker, include_struck)

    @app.get("/v1/read/{name}", dependencies=[Depends(verify_auth)])
    def execute_read(name: str, request: Request) -> Any:
        q = request.query_params
        norm = name.lower().replace("-", "_")

        if norm == "agents":
            return runtime.read.agents()
        if norm == "chat_topics":
            agent = q.get("agent", "").strip()
            if not agent:
                raise HTTPException(status_code=422, detail="agent is required")
            return runtime.read.chat_topics(agent)
        if norm == "health":
            return runtime.read.health().model_dump()
        elif norm == "portfolio":
            p = runtime.read.portfolio()
            return p.model_dump() if p else None
        elif norm == "orders":
            status = q.get("status")
            limit = int(q.get("limit", 50))
            return [o.model_dump() for o in runtime.read.orders(status=status, limit=limit)]
        elif norm == "order":
            order_id = int(q.get("id") or q.get("order_id", 0))
            ord_obj = runtime.read.order(order_id)
            if not ord_obj:
                raise HTTPException(status_code=404, detail="Order not found")
            return ord_obj.model_dump()
        elif norm == "trades":
            status = q.get("status")
            ticker = q.get("ticker")
            limit = int(q.get("limit", 50))
            return [
                t.model_dump()
                for t in runtime.read.trades(status=status, ticker=ticker, limit=limit)
            ]
        elif norm == "cycles":
            ticker = q.get("ticker")
            status = q.get("status")
            limit = int(q.get("limit", 50))
            return [
                c.model_dump()
                for c in runtime.read.cycles(ticker=ticker, status=status, limit=limit)
            ]
        elif norm == "cycle":
            cycle_id = int(q.get("id") or q.get("cycle_id", 0))
            c_obj = runtime.read.cycle(cycle_id)
            if not c_obj:
                raise HTTPException(status_code=404, detail="Cycle not found")
            return c_obj.model_dump()
        elif norm == "chat":
            agent = q.get("agent", "")
            topic = q.get("topic", "")
            limit = int(q.get("limit", 50))
            return [
                m.model_dump() for m in runtime.read.chat(agent=agent, topic=topic, limit=limit)
            ]
        elif norm == "proposals":
            return runtime.read.proposals(q.get("status"), q.get("ticker"), int(q.get("limit", 50)))
        elif norm == "dossiers":
            return runtime.read.dossiers(int(q.get("limit", 50)))
        elif norm in ("dossier", "dossier_history"):
            ticker = q.get("ticker", "").strip()
            if not ticker:
                raise HTTPException(status_code=422, detail="ticker is required")
            if norm == "dossier_history":
                return runtime.read.dossier_history(ticker, int(q.get("limit", 50)))
            version = q.get("version")
            dossier = (
                runtime.read.dossier_version(ticker, int(version))
                if version
                else runtime.read.dossier(ticker)
            )
            if dossier is None:
                raise HTTPException(status_code=404, detail="Dossier not found")
            return dossier
        elif norm == "ticker_state":
            ticker = q.get("ticker", "")
            state = runtime.read.ticker_state(ticker)
            return state or {}
        elif norm == "watchlist":
            return [w.model_dump() for w in runtime.read.watchlist()]
        elif norm == "inbox":
            unread_only = q.get("unread_only", "false").lower() in ("true", "1")
            limit = int(q.get("limit", 50))
            return [
                i.model_dump() for i in runtime.read.inbox(unread_only=unread_only, limit=limit)
            ]
        elif norm == "scheduled_tasks":
            status = q.get("status")
            limit = int(q.get("limit", 50))
            return [
                t.model_dump() for t in runtime.read.scheduled_tasks(status=status, limit=limit)
            ]
        elif norm == "news":
            return runtime.read.news_items(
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
            item = runtime.read.news_item_detail(nid)
            if not item:
                raise HTTPException(status_code=404, detail="News item not found")
            return item
        elif norm == "news_sources":
            return runtime.read.news_sources_list()
        elif norm == "calendar":
            return runtime.read.calendar_events(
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
            return runtime.read.bridge_conversations(limit=limit, q=query_text, archived=archived)
        elif norm == "bridge_conversation":
            conv_id_str = q.get("id") or q.get("conversation_id")
            if not conv_id_str:
                raise HTTPException(status_code=422, detail="id is required")
            limit = int(q.get("limit", 100))
            before = int(q.get("before")) if q.get("before") else None
            conv = runtime.read.bridge_conversation(id=int(conv_id_str), limit=limit, before=before)
            if conv is None:
                raise HTTPException(status_code=404, detail="Bridge conversation not found")
            return conv
        elif norm == "bridge_actions":
            status = q.get("status")
            conv_id = int(q.get("conversation_id")) if q.get("conversation_id") else None
            limit = int(q.get("limit", 50))
            return runtime.read.bridge_actions(status=status, conversation_id=conv_id, limit=limit)
        elif norm == "briefing":
            since = q.get("since")
            return runtime.read.briefing(since=since)
        elif norm == "data_catalog":
            return runtime.read.data_catalog()
        else:
            raise HTTPException(status_code=404, detail=f"Read endpoint '{name}' not found")

    @app.get("/v1/events", dependencies=[Depends(verify_auth)])
    async def stream_events(request: Request) -> StreamingResponse:
        after_param = request.query_params.get("after")
        last_id_hdr = request.headers.get("Last-Event-ID")
        after_id = (
            int(after_param)
            if after_param is not None
            else (int(last_id_hdr) if last_id_hdr else None)
        )

        queue: asyncio.Queue[Event | None] = asyncio.Queue(maxsize=100)
        loop = asyncio.get_running_loop()

        def _on_bus_event(event: Event) -> None:
            def _put():
                try:
                    queue.put_nowait(event)
                except asyncio.QueueFull:
                    # Client is too slow: push None sentinel to trigger disconnect and client replay
                    try:
                        queue.put_nowait(None)
                    except asyncio.QueueFull:
                        pass

            loop.call_soon_threadsafe(_put)

        async def event_generator():
            runtime.bus.add_listener(_on_bus_event)
            seen_ids: set[int] = set()
            try:
                # 1. Replay past events
                if after_id is not None:
                    past_events = await asyncio.to_thread(
                        runtime.event_log.since, after_id=after_id
                    )
                    for pe in past_events:
                        seen_ids.add(pe.id)
                        payload_json = json.dumps(pe.payload, default=str)
                        yield f"id: {pe.id}\nevent: {pe.type}\ndata: {payload_json}\n\n"

                # 2. Async queue consumer without blocking threadpool
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        event = await asyncio.wait_for(queue.get(), timeout=15.0)
                        if event is None:
                            # Queue was full: close connection so client reconnects with Last-Event-ID
                            logger.warning(
                                "SSE queue full for client, closing connection to force replay"
                            )
                            break
                        if event.id in seen_ids:
                            continue
                        seen_ids.add(event.id)
                        payload_json = json.dumps(event.payload, default=str)
                        yield f"id: {event.id}\nevent: {event.type}\ndata: {payload_json}\n\n"
                    except TimeoutError:
                        yield ": ping\n\n"
            finally:
                runtime.bus.remove_listener(_on_bus_event)

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
        )

    _mount_frontend(app, frontend_dir)
    return app


def default_frontend_dir() -> Path:
    """Built SPA shipped with the engine (``frontend/dist`` next to the code)."""
    return Path(__file__).resolve().parent.parent / "frontend" / "dist"


def _mount_frontend(app: FastAPI, frontend_dir: Path | None) -> None:
    """Serve the built cockpit at ``/`` with index.html fallback for client routes.

    API (``/v1/*``) and ``/healthz`` are registered first and never shadowed. Without a build
    (local development with the Vite dev server) nothing is mounted.
    """
    root = (frontend_dir or default_frontend_dir()).resolve()
    index = root / "index.html"
    if not index.is_file():
        return

    @app.get("/{path:path}", include_in_schema=False)
    def serve_frontend(path: str) -> Response:
        if path.startswith("v1/") or path == "v1" or path == "healthz":
            raise HTTPException(status_code=404, detail="Not found")
        candidate = (root / path).resolve()
        if path and candidate.is_file() and candidate.is_relative_to(root):
            return FileResponse(candidate)
        return FileResponse(index, headers={"Cache-Control": "no-cache"})
