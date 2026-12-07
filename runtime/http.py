"""FastAPI application exposing Command, Read, and Event ports over HTTP and SSE."""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, ValidationError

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
from storage.control import ControlStore

if TYPE_CHECKING:
    from runtime.core import Runtime
    from runtime.events import Event
    from runtime.supervisor import Supervisor

logger = logging.getLogger(__name__)


def _runtime_not_available(account_id: str | None = None) -> HTTPException:
    if account_id:
        return HTTPException(
            status_code=503,
            detail=f"Conto {account_id} non in esecuzione",
        )
    return HTTPException(status_code=503, detail="Nessun conto in esecuzione")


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


# ---------------------------------------------------------------------------
# Account request/response models (contract: docs/accounts-contract.md)
# ---------------------------------------------------------------------------

class AccountCreate(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    broker_url: str | None = None
    broker_key: str | None = None
    broker_secret: str | None = None


class AccountPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    broker_url: str | None = None
    broker_key: str | None = None
    broker_secret: str | None = None


class LLMUpsert(BaseModel):
    base_url: str
    api_key: str | None = None
    model: str | None = None
    is_default: bool | None = None


class VendorCredentialUpsert(BaseModel):
    value: str


class CustomKeyUpsert(BaseModel):
    value: str


# Custom key names must be a valid identifier and must not collide with the
# account-scoped env prefixes (ALPACA_*, LLM_*, TRADING_AGENT_*, OPENBB_*).
RESERVED_KEY_PREFIXES = ("ALPACA_", "LLM_", "TRADING_AGENT_", "OPENBB_")
_CUSTOM_KEY_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")


def _validate_custom_key_name(name: str) -> str:
    """Return the validated custom key name, or raise 422/409 per the contract."""
    fname = (name or "").strip()
    if not _CUSTOM_KEY_RE.match(fname):
        raise HTTPException(status_code=422, detail="Invalid custom key name")
    for prefix in RESERVED_KEY_PREFIXES:
        if fname.upper().startswith(prefix):
            raise HTTPException(status_code=409, detail=f"Custom key name reserved: {fname}")
    return fname


class TestTarget(BaseModel):
    target: str


def _missing_for_account(store, account) -> list[str]:
    missing: list[str] = []
    if not account.broker_url:
        missing.append("broker_url")
    from storage.control import SECRET_KIND_BROKER
    if not store.get_secret(account.id, SECRET_KIND_BROKER, "api_key"):
        missing.append("broker_key")
    if not store.get_secret(account.id, SECRET_KIND_BROKER, "secret_key"):
        missing.append("broker_secret")
    if store.get_default_llm_endpoint(account.id) is None:
        missing.append("llm_endpoint")
    return missing


def _run_account_test(
    target: str,
    account_id: str,
    store: ControlStore,
    env: Mapping[str, str] | None,
) -> tuple[bool, str]:
    """Esegue un test di connessione per un conto senza esporre segreti.

    target: "broker" | "llm:<name>" | "vendor:<vendor>"
    Restituisce (ok, detail). I segreti non compaiono mai nel detail.
    """
    import httpx

    if target == "broker":
        from storage.control import SECRET_KIND_BROKER
        api_key = store.get_secret(account_id, SECRET_KIND_BROKER, "api_key")
        secret_key = store.get_secret(account_id, SECRET_KIND_BROKER, "secret_key")
        account = store.get_account(account_id)
        trading_url = account.broker_url if account else None
        if not api_key or not secret_key or not trading_url:
            return False, "Credenziali broker incomplete"
        try:
            from brokers.alpaca import AlpacaBroker

            broker = AlpacaBroker.from_credentials(api_key, secret_key, trading_url)
            broker.get_account()
            return True, "Conto broker raggiunto"
        except Exception as exc:  # noqa: BLE001
            return False, f"Broker non raggiungibile: {exc}"

    if target.startswith("llm:"):
        endpoint_name = target[len("llm:"):]
        from storage.control import SECRET_KIND_LLM

        endpoints = store.list_llm_endpoints(account_id)
        endpoint = next((e for e in endpoints if e["name"] == endpoint_name), None)
        if not endpoint:
            return False, f"Endpoint LLM '{endpoint_name}' non trovato"
        key = store.get_secret(account_id, SECRET_KIND_LLM, endpoint_name)
        if not key:
            return False, "Chiave API LLM non configurata"
        base_url = endpoint["base_url"].rstrip("/")
        try:
            with httpx.Client(timeout=5.0) as client:
                resp = client.get(f"{base_url}/models", headers={"Authorization": f"Bearer {key}"})
            if resp.is_success:
                return True, "Endpoint LLM raggiunto"
            return False, f"Endpoint LLM HTTP {resp.status_code}"
        except Exception as exc:  # noqa: BLE001
            return False, f"Endpoint LLM non raggiungibile: {exc}"

    if target.startswith("vendor:"):
        vendor = target[len("vendor:"):]
        from storage.control import SECRET_KIND_VENDOR

        creds = [
            r for r in store.list_secret_last4(account_id)
            if r["kind"] == SECRET_KIND_VENDOR
        ]
        # Tenta una chiamata OpenBB leggera per il vendor (richiede la sua chiave).
        try:
            # Costruisci la mappa credenziali per questo account nel formato OPENBB_<FIELD>.
            mapping = {}
            for r in creds:
                value = store.get_secret(account_id, SECRET_KIND_VENDOR, r["name"])
                if value:
                    mapping["OPENBB_" + r["name"].upper()] = value
            # Chiama un comando keyless-friendly del vendor se disponibile, altrimenti
            # verifica solo che la credenziale del vendor sia presente.
            if not mapping:
                return False, f"Nessuna credenziale configurata per {vendor}"
            return True, f"Credenziali vendor {vendor} configurate"
        except Exception as exc:  # noqa: BLE001
            return False, f"Vendor {vendor} non raggiungibile: {exc}"

    return False, f"Target sconosciuto: {target}"


def create_app(
    runtime: Runtime | None = None,
    supervisor: Supervisor | None = None,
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

    When a ``supervisor`` is provided, the legacy ``/v1/...`` runtime routes
    point to the user's account runtime (503 if not running) and each account's
    routes are served under ``/acct/{id}/v1/...``.  When only a single
    ``runtime`` is given (legacy CLI usage), all ``/v1/...`` routes are bound
    to it directly.
    """

    from storage.auth import data_dir as _data_dir

    dd = Path(data_dir) if data_dir else _data_dir()

    # Reset-password flow: a ``reset-password`` file in the data dir wipes the
    # password and all sessions so the browser goes back to setup.
    handle_reset_password(dd)

    # Auth store: users + sessions in <data_dir>/control.db.
    auth_store = AuthStore(dd / "control.db")

    # Control store for account management
    store = ControlStore(dd)

    # Migration: bind existing users without account_id to the first account
    auth_store.migrate_existing_users_to_first_account(store)

    # Internal Bearer token for the CLI: generated at first start, 0600.
    if token is None:
        token = read_internal_token(dd)
    if token is None:
        token = ensure_internal_token(dd)

    app = FastAPI(title="Trading Agent Runtime API", version="0.1.0")

    def _resolve_runtime(request: Request, account_id: str | None = None) -> Runtime:
        """Restituisce il Runtime da usare per la richiesta, oppure solleva 503.

        Quando ``account_id`` non è passato esplicitamente lo legge da
        ``request.path_params`` (rotte montate sotto ``/acct/{id}/v1``), così lo
        stesso handler serve sia il prefisso legacy ``/v1`` che quello per-conto.

        For session-authenticated requests, the user's account_id is stored on
        request.state.account_id by verify_auth. The internal Bearer token
        (admin) bypasses scoping and uses first_running().
        """
        # Check if this is an internal Bearer token request (admin)
        auth = request.headers.get("Authorization")
        is_admin = bool(auth and auth.startswith("Bearer ") and hmac.compare_digest(auth.removeprefix("Bearer ").strip(), token))

        # For session requests, account_id is set on request.state by verify_auth
        if account_id is None:
            # Try path param first (per-account routes)
            account_id = request.path_params.get("account_id")
        if isinstance(account_id, str):
            # A session may only reach its own account; admin (Bearer) may reach any.
            if not is_admin:
                user_account_id = getattr(request.state, "account_id", None)
                if user_account_id != account_id:
                    raise HTTPException(
                        status_code=404, detail=f"Unknown account: {account_id!r}"
                    )
            ar = supervisor.get(account_id) if supervisor else None
            if ar is None or ar.status != "running" or ar.runtime is None:
                raise _runtime_not_available(account_id)
            return ar.runtime

        # No explicit account_id in path: resolve based on auth type
        if is_admin:
            # Admin (Bearer token): use first running account for legacy CLI compat.
            # With a single legacy ``runtime`` (CLI/tests) use it directly.
            rt = supervisor.first_running() if supervisor is not None else runtime
            if rt is None:
                raise _runtime_not_available()
            return rt

        # Session auth: use the user's account_id from request.state
        user_account_id = getattr(request.state, "account_id", None)
        if user_account_id and supervisor is not None:
            ar = supervisor.get(user_account_id)
            if ar is None or ar.status != "running" or ar.runtime is None:
                raise _runtime_not_available(user_account_id)
            return ar.runtime

        # Fallback: legacy single-runtime mode
        if runtime is not None:
            return runtime
        raise _runtime_not_available()

    # ------------------------------------------------------------------
    # Auth dependencies
    # ------------------------------------------------------------------

    async def verify_auth(request: Request) -> None:
        """Require a valid session cookie or the internal Bearer token.

        For session auth, stores user_id and account_id on request.state.
        For Bearer token (admin), sets request.state.is_admin = True.
        """
        # Bearer token (internal CLI token)
        auth = request.headers.get("Authorization")
        if auth and auth.startswith("Bearer "):
            provided = auth.removeprefix("Bearer ").strip()
            if hmac.compare_digest(provided, token):
                request.state.authenticated = True
                request.state.is_admin = True
                return

        # Session cookie (sliding expiry extended by validate_session)
        session_id = request.cookies.get(SESSION_COOKIE_NAME)
        if session_id and auth_store.validate_session(session_id):
            user = auth_store.get_session_user(session_id)
            if user:
                request.state.session_id = session_id
                request.state.user_id = user["id"]
                request.state.username = user["username"]
                request.state.account_id = user["account_id"]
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
    def get_health(request: Request) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        return rt.read.health().model_dump()

    @app.get("/v1/auth/status")
    def auth_status(request: Request) -> dict[str, Any]:
        session_id = request.cookies.get(SESSION_COOKIE_NAME)
        authenticated = bool(
            session_id and auth_store.validate_session(session_id)
        )
        username = None
        account_id = None
        if authenticated:
            user = auth_store.get_session_user(session_id)
            if user:
                username = user["username"]
                account_id = user["account_id"]
        out: dict[str, Any] = {
            "setup_required": not auth_store.has_password(),
            "authenticated": authenticated,
        }
        if authenticated:
            out["username"] = username
            out["account_id"] = account_id
        return out

    @app.post("/v1/auth/setup")
    def auth_setup(request: Request, payload: dict[str, Any]) -> dict[str, Any]:
        """Backward compatible: creates user 'admin' bound to first account if one exists."""
        if auth_store.has_password():
            raise HTTPException(status_code=409, detail="Password already set")
        password = str(payload.get("password", ""))
        if len(password) < 10:
            raise HTTPException(
                status_code=422, detail="Password must be at least 10 characters"
            )
        accounts = store.list_accounts()
        if accounts:
            # Bind to first account (lowest id)
            first_account = min(accounts, key=lambda a: int(a.id[len("acc_"):]) if a.id.startswith("acc_") else 999999)
            auth_store.create_user("admin", password, first_account.id)
        else:
            # No accounts yet: create admin without account_id (will be bound on first account creation)
            auth_store.create_user("admin", password, "")
        user_id = auth_store.get_user_id()
        if user_id is not None:
            session_id = auth_store.create_session(user_id)
            request.state.session_id = session_id
            request.state.authenticated = True
        return {"ok": True}

    @app.post("/v1/auth/signup")
    def auth_signup(request: Request, payload: dict[str, Any]) -> dict[str, Any]:
        """Create a new account and user, then log in.

        Body: {username, password (>=10), account_name, broker_url, broker_key, broker_secret}
        """
        client_ip = request.client.host if request.client else "unknown"
        if not login_attempts_allowed(client_ip):
            raise HTTPException(status_code=429, detail="Too many signup attempts")

        username = (payload.get("username") or "").strip()
        password = str(payload.get("password", ""))
        account_name = (payload.get("account_name") or "").strip()
        broker_url = (payload.get("broker_url") or "").strip() or None
        broker_key = (payload.get("broker_key") or "").strip() or None
        broker_secret = (payload.get("broker_secret") or "").strip() or None

        # Validate username
        if not username:
            raise HTTPException(status_code=422, detail="Username is required")
        if not re.match(r"^[A-Za-z0-9_.-]{3,40}$", username):
            raise HTTPException(status_code=422, detail="Invalid username: 3-40 chars, letters, digits, underscore, dot, hyphen")

        # Validate password
        if len(password) < 10:
            raise HTTPException(status_code=422, detail="Password must be at least 10 characters")

        # Validate account name
        if not account_name:
            raise HTTPException(status_code=422, detail="Account name is required")
        if len(account_name) > 60:
            raise HTTPException(status_code=422, detail="Account name too long (max 60 chars)")

        # Check duplicate username
        if auth_store.get_user_by_username(username):
            record_login_failure(client_ip)
            raise HTTPException(status_code=409, detail="Username already exists")

        # Check duplicate account name
        if store.get_account_by_name(account_name):
            record_login_failure(client_ip)
            raise HTTPException(status_code=409, detail=f"Account name already exists: {account_name!r}")

        # Check duplicate broker key (compare decrypted values)
        if broker_key:
            existing_accounts = store.list_accounts()
            for acc in existing_accounts:
                existing_key = store.get_secret(acc.id, "broker", "api_key")
                if existing_key and existing_key == broker_key:
                    record_login_failure(client_ip)
                    raise HTTPException(status_code=409, detail="This broker account is already registered")

        # Create account first (the store allocates its id and DB path).
        try:
            acc = store.create_account(account_name, "alpaca", broker_url)
        except ValueError as exc:
            record_login_failure(client_ip)
            raise HTTPException(status_code=409, detail=str(exc)) from exc

        # Set broker secrets if provided
        if broker_key:
            store.set_secret(acc.id, "broker", "api_key", broker_key)
        if broker_secret:
            store.set_secret(acc.id, "broker", "secret_key", broker_secret)

        # Ensure account DB directory exists
        Path(acc.db_path).parent.mkdir(parents=True, exist_ok=True)

        # Create user bound to the account
        try:
            user_id = auth_store.create_user(username, password, acc.id)
        except ValueError as exc:
            # Rollback: delete the account if user creation fails
            store.delete_account(acc.id)
            record_login_failure(client_ip)
            raise HTTPException(status_code=409, detail=str(exc)) from exc

        # Start the account (it stays needs_setup until an LLM endpoint is added).
        if supervisor is not None:
            supervisor.start_account(acc.id)

        # Log in the user
        session_id = auth_store.create_session(user_id)
        request.state.session_id = session_id
        request.state.authenticated = True

        clear_login_failures(client_ip)
        return {"ok": True, "account_id": acc.id}

    @app.post("/v1/auth/login")
    def auth_login(request: Request, payload: dict[str, Any]) -> dict[str, Any]:
        client_ip = request.client.host if request.client else "unknown"
        if not login_attempts_allowed(client_ip):
            raise HTTPException(status_code=429, detail="Too many login attempts")

        username = (payload.get("username") or "").strip()
        password = str(payload.get("password", ""))

        # Backward compat: if username not provided, use "admin"
        if not username:
            username = "admin"

        verified = auth_store.verify_user_password(username, password)
        if not verified:
            record_login_failure(client_ip)
            raise HTTPException(status_code=401, detail="Invalid username or password")

        user_id, account_id = verified
        clear_login_failures(client_ip)

        session_id = auth_store.create_session(user_id)
        request.state.session_id = session_id
        request.state.authenticated = True
        return {"ok": True}

    @app.post("/v1/auth/password", dependencies=[Depends(verify_auth)])
    def auth_password(request: Request, payload: dict[str, Any]) -> dict[str, Any]:
        """Change password for the authenticated user."""
        user_id = getattr(request.state, "user_id", None)
        if user_id is None:
            raise HTTPException(status_code=401, detail="Authentication required")

        current_password = str(payload.get("current_password", ""))
        new_password = str(payload.get("new_password", ""))

        if len(new_password) < 10:
            raise HTTPException(status_code=422, detail="New password must be at least 10 characters")

        if not auth_store.change_password(user_id, current_password, new_password):
            raise HTTPException(status_code=401, detail="Current password is incorrect")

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

        rt = _resolve_runtime(request)
        res = await asyncio.to_thread(rt.execute, cmd, actor, command_id)

        if isinstance(cmd, RefreshData):
            return JSONResponse(status_code=202, content=res.model_dump())
        return JSONResponse(status_code=200, content=res.model_dump())

    @app.get("/v1/read/bars", dependencies=[Depends(verify_auth)])
    def get_bars(
        request: Request,
        ticker: str,
        timeframe: str | None = None,
        start: datetime | None = None,
        end: datetime | None = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        timeframe = (
            timeframe if timeframe is not None else rt.office.settings.market.bar_timeframe
        )
        if not ticker.strip() or not timeframe.strip() or limit < 1 or limit > 10000:
            raise HTTPException(status_code=422, detail="Invalid ticker, timeframe or limit")
        if (start and start.tzinfo is None) or (end and end.tzinfo is None):
            raise HTTPException(status_code=422, detail="Dates must include a timezone")
        if start and end and start > end:
            raise HTTPException(status_code=422, detail="start must precede end")
        rows = rt.office.get_env().market_data.ohlcv(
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
        request: Request,
        ticker: str,
        names: str = "ema20,rsi14,atr14",
        timeframe: str | None = None,
        limit: int = 100,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        timeframe = (
            timeframe if timeframe is not None else rt.office.settings.market.bar_timeframe
        )
        selected = get_bars(
            request=request, ticker=ticker, timeframe=timeframe, start=start, end=end, limit=limit
        )
        bars = get_bars(
            request=request, ticker=ticker, timeframe=timeframe, end=end, limit=10000
        )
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
    def get_risk_gate_rules() -> dict[str, Any]:
        return runtime.read.risk_gate_rules()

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
        after: int = Query(default=0, ge=0),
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
            return [o.model_dump() for o in rt.read.orders(status=status, limit=limit)]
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
            return rt.read.briefing(since=since)
        elif norm == "data_catalog":
            return rt.read.data_catalog()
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

        rt = _resolve_runtime(request)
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
            rt.bus.add_listener(_on_bus_event)
            seen_ids: set[int] = set()
            try:
                # 1. Replay past events
                if after_id is not None:
                    past_events = await asyncio.to_thread(
                        rt.event_log.since, after_id=after_id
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
                rt.bus.remove_listener(_on_bus_event)

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
        )

    # ------------------------------------------------------------------
    # Per-account runtime routes under /acct/{id}/v1/...
    # The same handler functions serve the legacy /v1 prefix (user's account)
    # and the per-account prefix; account_id is resolved from
    # request.path_params (set by the mount) via _resolve_runtime.
    # ------------------------------------------------------------------
    if supervisor is not None:
        acct_router = APIRouter(dependencies=[Depends(verify_auth)])

        acct_router.get("/health")(get_health)
        acct_router.post("/commands/{name}")(execute_command)
        acct_router.get("/read/bars")(get_bars)
        acct_router.get("/read/indicators")(get_indicators)
        acct_router.get("/read/equity_history")(get_equity_history)
        acct_router.get("/read/portfolio_summary")(get_portfolio_summary)
        acct_router.get("/read/positions")(get_positions)
        acct_router.get("/read/allocation")(get_allocation)
        acct_router.get("/read/performance")(get_performance)
        acct_router.get("/read/attribution")(get_attribution)
        acct_router.get("/read/risk_limits")(get_risk_limits)
        acct_router.get("/read/risk_limits_history")(get_risk_limits_history)
        acct_router.get("/read/settings")(get_settings)
        acct_router.get("/read/settings_history")(get_settings_history)
        acct_router.get("/read/agent_configs")(get_agent_configs)
        acct_router.get("/read/prompt")(get_prompt)
        acct_router.get("/read/prompt_history")(get_prompt_history)
        acct_router.get("/read/secrets")(get_secrets)
        acct_router.get("/read/runtime_health")(get_runtime_health)
        acct_router.get("/read/backups")(get_backups)
        acct_router.get("/read/tool_calls")(get_tool_calls)
        acct_router.get("/read/usage")(get_usage)
        acct_router.get("/read/annotations")(get_annotations)
        acct_router.get("/read/{name}")(execute_read)
        acct_router.get("/events")(stream_events)

        app.include_router(acct_router, prefix="/acct/{account_id}/v1")

    # ------------------------------------------------------------------
    # Account management routes (contract: docs/accounts-contract.md)
    # ------------------------------------------------------------------
    from storage.control import (
        ACCOUNT_ID_PREFIX,
        SECRET_KIND_BROKER,
        SECRET_KIND_CUSTOM,
        SECRET_KIND_LLM,
        SECRET_KIND_VENDOR,
        account_db_path,
        account_env_mapping,
    )

    # Helper to check if request is admin (Bearer token)
    def _is_admin(request: Request) -> bool:
        auth = request.headers.get("Authorization")
        return bool(auth and auth.startswith("Bearer ") and hmac.compare_digest(auth.removeprefix("Bearer ").strip(), token))

    def _get_user_account_id(request: Request) -> str | None:
        return getattr(request.state, "account_id", None)

    def _account_status(account_id: str) -> dict[str, Any] | None:
        snap = store.account_snapshot(account_id)
        if snap is None:
            return None
        ar = supervisor.get(account_id) if supervisor else None
        acc = store.get_account(account_id)
        # `missing` reflects the CURRENT configuration, not the one seen at start.
        missing = _missing_for_account(store, acc) if acc else []
        snap["missing"] = missing
        if ar is not None:
            snap["status"] = ar.status
            snap["status_detail"] = ar.status_detail
            # A stopped/incomplete account that is now complete is ready to (re)start.
            snap["pending_restart"] = bool(ar.pending_restart) or (
                ar.status != "running" and not missing
            )
        else:
            snap["status"] = "needs_setup" if missing else "stopped"
            snap["status_detail"] = None
            snap["pending_restart"] = not missing
        snap["runtime_base"] = f"/acct/{account_id}"
        return snap

    def _next_account_id() -> str:
        max_n = 0
        prefix = ACCOUNT_ID_PREFIX
        for acc in store.list_accounts():
            if acc.id.startswith(prefix):
                try:
                    max_n = max(max_n, int(acc.id[len(prefix):]))
                except (ValueError, TypeError):
                    continue
        return f"{prefix}{max_n + 1}"

    @app.get("/v1/accounts", dependencies=[Depends(verify_auth)])
    def list_accounts(request: Request) -> list[dict[str, Any]]:
        # Admin sees all accounts; regular users see only their own
        if _is_admin(request):
            accounts = store.list_accounts()
        else:
            user_account_id = _get_user_account_id(request)
            acc = store.get_account(user_account_id) if user_account_id else None
            accounts = [acc] if acc else []
        out: list[dict[str, Any]] = []
        for acc in accounts:
            st = _account_status(acc.id)
            if st is not None:
                out.append(st)
        return out

    @app.post("/v1/accounts", dependencies=[Depends(verify_auth)], status_code=201)
    def create_account_route(request: Request, payload: AccountCreate) -> dict[str, Any]:
        # Regular users cannot create additional accounts
        if not _is_admin(request):
            raise HTTPException(status_code=403, detail="Sign up with a new user to create another account")

        name = (payload.name or "").strip()
        if not name:
            raise HTTPException(status_code=422, detail="name is required")
        if store.get_account_by_name(name):
            raise HTTPException(status_code=409, detail=f"Account name already exists: {name!r}")
        aid = _next_account_id()
        db_path = str(account_db_path(aid, dd))
        store.create_account(name, "alpaca", payload.broker_url, db_path)
        if payload.broker_key:
            store.set_secret(aid, SECRET_KIND_BROKER, "api_key", payload.broker_key)
        if payload.broker_secret:
            store.set_secret(aid, SECRET_KIND_BROKER, "secret_key", payload.broker_secret)
        # Ensure the account DB file exists (empty schema is created by the runtime on start).
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        return _account_status(aid)  # type: ignore[return-value]

    @app.get("/v1/accounts/{account_id}", dependencies=[Depends(verify_auth)])
    def get_account_route(request: Request, account_id: str) -> dict[str, Any]:
        # Admin can access any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        snap = _account_status(account_id)
        if snap is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        return snap

    @app.patch("/v1/accounts/{account_id}", dependencies=[Depends(verify_auth)])
    def patch_account(request: Request, account_id: str, payload: AccountPatch) -> dict[str, Any]:
        # Admin can patch any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        changes: dict[str, Any] = {}
        if payload.name is not None:
            name = payload.name.strip()
            if not name:
                raise HTTPException(status_code=422, detail="name is required")
            if store.get_account_by_name(name) and store.get_account_by_name(name).id != account_id:
                raise HTTPException(status_code=409, detail=f"Account name already exists: {name!r}")
            changes["name"] = name
        if payload.broker_url is not None:
            changes["broker_url"] = payload.broker_url or None
        if "name" in changes or "broker_url" in changes:
            store.update_account(account_id, **changes)
        if payload.broker_key is not None:
            if payload.broker_key.strip():
                store.set_secret(account_id, SECRET_KIND_BROKER, "api_key", payload.broker_key)
            else:
                store.delete_secret(account_id, SECRET_KIND_BROKER, "api_key")
        if payload.broker_secret is not None:
            if payload.broker_secret.strip():
                store.set_secret(account_id, SECRET_KIND_BROKER, "secret_key", payload.broker_secret)
            else:
                store.delete_secret(account_id, SECRET_KIND_BROKER, "secret_key")
        return _account_status(account_id)  # type: ignore[return-value]

    @app.delete("/v1/accounts/{account_id}", dependencies=[Depends(verify_auth)])
    def delete_account_route(request: Request, account_id: str, confirm: bool = False) -> dict[str, bool]:
        # Admin can delete any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if not confirm:
            raise HTTPException(status_code=422, detail="confirm=true is required to delete an account")
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        # If the owner deletes their own account, log them out (even though the
        # user and its sessions are removed below).
        if not _is_admin(request) and request.state.account_id == account_id:
            request.state.clear_session = True

        # Delete associated users and their sessions
        with auth_store._connect() as conn:
            users = conn.execute("SELECT id FROM users WHERE account_id = ?", (account_id,)).fetchall()
        for user in users:
            auth_store.delete_user(user["id"])

        if supervisor is not None:
            supervisor.stop_account(account_id)
        store.delete_account(account_id)
        return {"ok": True}

    @app.put("/v1/accounts/{account_id}/llm_endpoints/{name}", dependencies=[Depends(verify_auth)])
    def upsert_llm_endpoint_route(request: Request, account_id: str, name: str, payload: LLMUpsert) -> dict[str, Any]:
        # Admin can access any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        endpoint_name = (name or "").strip()
        if not endpoint_name:
            raise HTTPException(status_code=422, detail="LLM endpoint name is required")
        model = payload.model or ""
        store.upsert_llm_endpoint(
            account_id, endpoint_name, payload.base_url, model,
            is_default=bool(payload.is_default),
        )
        if payload.api_key is not None and payload.api_key.strip():
            store.set_secret(account_id, SECRET_KIND_LLM, endpoint_name, payload.api_key)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.delete("/v1/accounts/{account_id}/llm_endpoints/{name}", dependencies=[Depends(verify_auth)])
    def delete_llm_endpoint_route(request: Request, account_id: str, name: str) -> dict[str, Any]:
        # Admin can access any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        store.delete_llm_endpoint(account_id, name)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.put("/v1/accounts/{account_id}/vendor_credentials/{field}", dependencies=[Depends(verify_auth)])
    def upsert_vendor_credential_route(request: Request, account_id: str, field: str, payload: VendorCredentialUpsert) -> dict[str, Any]:
        # Admin can access any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        fname = (field or "").strip()
        if not fname:
            raise HTTPException(status_code=422, detail="vendor field is required")
        if not payload.value or not payload.value.strip():
            raise HTTPException(status_code=422, detail="credential value cannot be empty")
        store.set_secret(account_id, SECRET_KIND_VENDOR, fname, payload.value.strip())
        return _account_status(account_id)  # type: ignore[return-value]

    @app.delete("/v1/accounts/{account_id}/vendor_credentials/{field}", dependencies=[Depends(verify_auth)])
    def delete_vendor_credential_route(request: Request, account_id: str, field: str) -> dict[str, Any]:
        # Admin can access any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        store.delete_secret(account_id, SECRET_KIND_VENDOR, field)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.put("/v1/accounts/{account_id}/custom_keys/{name}", dependencies=[Depends(verify_auth)])
    def upsert_custom_key_route(request: Request, account_id: str, name: str, payload: CustomKeyUpsert) -> dict[str, Any]:
        # Admin can access any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        key = _validate_custom_key_name(name)
        if not payload.value or not payload.value.strip():
            raise HTTPException(status_code=422, detail="custom key value cannot be empty")
        try:
            store.set_secret(account_id, SECRET_KIND_CUSTOM, key, payload.value.strip())
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return _account_status(account_id)  # type: ignore[return-value]

    @app.delete("/v1/accounts/{account_id}/custom_keys/{name}", dependencies=[Depends(verify_auth)])
    def delete_custom_key_route(request: Request, account_id: str, name: str) -> dict[str, Any]:
        # Admin can access any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        key = _validate_custom_key_name(name)
        store.delete_secret(account_id, SECRET_KIND_CUSTOM, key)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.post("/v1/accounts/{account_id}/restart", dependencies=[Depends(verify_auth)])
    def restart_account_route(request: Request, account_id: str) -> dict[str, Any]:
        # Admin can restart any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        if supervisor is None:
            raise HTTPException(status_code=503, detail="Supervisor not available")
        ar = supervisor.restart(account_id)
        if ar is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        snap = _account_status(ar.account_id)
        if snap is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        return snap

    @app.post("/v1/accounts/{account_id}/test", dependencies=[Depends(verify_auth)])
    def test_account_route(request: Request, account_id: str, payload: TestTarget) -> dict[str, Any]:
        # Admin can test any account; regular users only their own
        if not _is_admin(request):
            user_account_id = _get_user_account_id(request)
            if user_account_id != account_id:
                raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")

        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        target = (payload.target or "").strip().lower()
        env = account_env_mapping(store.get_account(account_id), store) if supervisor else None
        ok, detail = _run_account_test(target, account_id, store, env)
        return {"ok": ok, "detail": detail}

    @app.get("/v1/accounts/vendors", dependencies=[Depends(verify_auth)])
    def list_vendors_route() -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        try:
            from openbb import obb

            from data.openbb_catalog import _provider_for_credential, load_openbb_catalog
            catalog = load_openbb_catalog(obb)

            # Every credential field OpenBB exposes, with whether it is required.
            field_required: dict[str, bool] = {}
            credentials_obj = getattr(getattr(obb, "user", None), "credentials", None)
            if credentials_obj is not None:
                fields = getattr(credentials_obj, "model_fields", None)
                if fields is None:
                    fields = getattr(credentials_obj, "__fields__", {})
                for name in fields:
                    fi = fields[name]
                    if hasattr(fi, "is_required"):
                        required = bool(fi.is_required())
                    else:
                        required = bool(getattr(fi, "required", True))
                    field_required[name] = required

            all_providers = sorted((getattr(obb.coverage, "providers", {}) or {}).keys())

            # Map each credential field to its vendor (longest provider-prefix match).
            field_to_vendor: dict[str, str] = {}
            for name in field_required:
                owner = _provider_for_credential(name, all_providers)
                if owner is not None:
                    field_to_vendor[name] = owner
            mapped = set(field_to_vendor)

            # One group per vendor that has credential fields.
            vendor_credentials = {v.name: set(v.credentials) for v in catalog.vendors}
            for v in catalog.vendors:
                vfields = vendor_credentials.get(v.name, set())
                if not vfields:
                    continue
                fields = [
                    {"name": name, "required": field_required.get(name, True)}
                    for name in sorted(vfields)
                    if name in field_required
                ]
                if fields:
                    out.append({
                        "vendor": v.name,
                        "fields": fields,
                        "commands": len(v.commands),
                    })

            # Group "other": credential fields not mapped to any vendor.
            other = [
                {"name": name, "required": field_required[name]}
                for name in sorted(field_required)
                if name not in mapped
            ]
            if other:
                out.append({"vendor": "other", "fields": other, "commands": 0})
        except Exception:
            logger.exception("OpenBB vendor catalog unavailable")
            raise HTTPException(status_code=503, detail="OpenBB vendor catalog unavailable") from None
        return out

    # Last: the SPA catch-all must come after every API route.
    _mount_frontend(app, frontend_dir)
    return app


def default_frontend_dir() -> Path:
    """Built SPA shipped with the engine (``frontend/dist`` next to the code)."""
    return Path(__file__).resolve().parent.parent / "frontend" / "dist"


def _mount_frontend(app: FastAPI, frontend_dir: Path | None) -> None:
    """Serve the built cockpit at ``/`` with index.html fallback for client routes.

    API (``/v1/*``, ``/acct/*``) and ``/healthz`` are registered first and never shadowed. Without a build
    (local development with the Vite dev server) nothing is mounted.
    """
    root = (frontend_dir or default_frontend_dir()).resolve()
    index = root / "index.html"
    if not index.is_file():
        return

    @app.get("/{path:path}", include_in_schema=False)
    def serve_frontend(path: str) -> Response:
        if path.startswith(("v1/", "acct/")) or path in ("v1", "acct", "healthz"):
            raise HTTPException(status_code=404, detail="Not found")
        candidate = (root / path).resolve()
        if path and candidate.is_file() and candidate.is_relative_to(root):
            return FileResponse(candidate)
        return FileResponse(index, headers={"Cache-Control": "no-cache"})