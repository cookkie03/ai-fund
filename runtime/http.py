"""create_app: assembles the runtime HTTP API (auth, commands, reads, events, accounts) and the cockpit frontend."""

from __future__ import annotations

import hmac
import logging
from pathlib import Path
from typing import TYPE_CHECKING

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse

from runtime.api.accounts import register_account_routes
from runtime.api.auth import register_auth_routes
from runtime.api.commands import register_command_routes
from runtime.api.events import register_event_routes
from runtime.api.market import register_market_routes
from runtime.api.reads import register_read_routes
from storage.auth import (
    SESSION_COOKIE_NAME,
    AuthStore,
    ensure_internal_token,
    ensure_read_only_token,
    handle_reset_password,
)
from storage.control import ControlStore

if TYPE_CHECKING:
    from runtime.core import Runtime
    from runtime.supervisor import Supervisor

logger = logging.getLogger(__name__)


def _runtime_not_available(account_id: str | None = None) -> HTTPException:
    if account_id:
        return HTTPException(
            status_code=503,
            detail=f"Account {account_id} not running",
        )
    return HTTPException(status_code=503, detail="No account running")

# ---------------------------------------------------------------------------
# Account request/response models (contract: docs/accounts-contract.md)
# ---------------------------------------------------------------------------

# Custom key names must be a valid identifier and must not collide with the
# account-scoped env prefixes (ALPACA_*, LLM_*, AI_FUND_*, OPENBB_*).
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
    cookie or a Bearer token: the internal one, or the read-only one
    (``<data_dir>/read-only-token``) for GET requests.  ``/healthz`` is unauthenticated for
    the Docker healthcheck.  The internal token is generated at first start and
    stored at ``<data_dir>/internal-token`` (0600); the CLI reads it when
    ``AI_FUND_API_TOKEN`` is not set.

    When a ``supervisor`` is provided, the legacy ``/v1/...`` runtime routes
    point to ``supervisor.first_running()`` (503 if none) and each account's
    routes are served under ``/acct/{id}/v1/...``.  When only a single
    ``runtime`` is given (legacy CLI usage), all ``/v1/...`` routes are bound
    to it directly.
    """

    from config.paths import data_dir as _data_dir

    dd = Path(data_dir) if data_dir else _data_dir()

    # Reset-password flow: a ``reset-password`` file in the data dir wipes the
    # password and all sessions so the browser goes back to setup.
    handle_reset_password(dd)

    # Auth store: users + sessions in <data_dir>/control.db.
    auth_store = AuthStore(dd / "control.db")

    # Internal Bearer token for the CLI: generated at first start, 0600.
    token = token or ensure_internal_token(dd)
    read_only_token = ensure_read_only_token(dd)

    # No openapi_url: the interactive docs would be the only pages outside the login.
    app = FastAPI(title="AI Fund Runtime API", version="0.1.0", openapi_url=None)

    def _resolve_runtime(request: Request, account_id: str | None = None) -> Runtime:
        """Returns the Runtime to use for the request, or raises 503.

        When ``account_id`` is not passed explicitly it reads it from
        ``request.path_params`` (routes mounted under ``/acct/{id}/v1``), so the
        same handler serves both the legacy ``/v1`` prefix and the per-account one.
        """
        if account_id is None:
            account_id = request.path_params.get("account_id")
        if isinstance(account_id, str):
            ar = supervisor.get(account_id) if supervisor else None
            if ar is None or ar.status != "running" or ar.runtime is None:
                raise _runtime_not_available(account_id)
            return ar.runtime
        if runtime is not None:
            return runtime
        if supervisor is not None:
            rt = supervisor.first_running()
        else:
            rt = None
        if rt is None:
            raise _runtime_not_available()
        return rt

    # ------------------------------------------------------------------
    # Auth dependencies
    # ------------------------------------------------------------------

    async def verify_auth(request: Request) -> None:
        """Require a valid session cookie, the internal token, or the read-only token for a GET."""
        auth = request.headers.get("Authorization")
        if auth and auth.startswith("Bearer "):
            # Bytes: compare_digest refuses strings with non-ASCII characters.
            provided = auth.removeprefix("Bearer ").strip().encode()
            if hmac.compare_digest(provided, token.encode()):
                return
            if hmac.compare_digest(provided, read_only_token.encode()):
                if request.method != "GET":
                    raise HTTPException(status_code=403, detail="This token is read-only")
                request.state.read_only = True
                return

        # Session cookie (sliding expiry extended by validate_session)
        session_id = request.cookies.get(SESSION_COOKIE_NAME)
        if session_id and auth_store.validate_session(session_id):
            request.state.session_id = session_id
            request.state.authenticated = True
            return

        raise HTTPException(status_code=401, detail="Authentication required")

    register_auth_routes(app, auth_store)
    store = ControlStore(dd)
    (execute_command,) = register_command_routes(app, _resolve_runtime, store, supervisor, verify_auth)
    get_bars, get_indicators = register_market_routes(app, _resolve_runtime, verify_auth)
    # Specific /v1/read/* routes are registered before the generic /v1/read/{name}.
    (
        execute_read,
        get_agent_configs,
        get_allocation,
        get_annotations,
        get_attribution,
        get_backups,
        get_broker_orders,
        get_closed_trades,
        get_equity_history,
        get_extractors,
        get_health,
        get_performance,
        get_portfolio_summary,
        get_positions,
        get_prompt,
        get_prompt_history,
        get_risk_gate_rules,
        get_risk_limits,
        get_risk_limits_history,
        get_runtime_health,
        get_secrets,
        get_settings,
        get_settings_history,
        get_tool_calls,
        get_usage,
    ) = register_read_routes(app, _resolve_runtime, verify_auth)
    (stream_events,) = register_event_routes(app, _resolve_runtime, verify_auth)
    # ------------------------------------------------------------------
    # Per-account runtime routes under /acct/{id}/v1/...
    # The same handler functions serve the legacy /v1 prefix (first running
    # account) and the per-account prefix; account_id is resolved from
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
        acct_router.get("/read/risk_gate_rules")(get_risk_gate_rules)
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
        acct_router.get("/read/broker_orders")(get_broker_orders)
        acct_router.get("/read/closed_trades")(get_closed_trades)
        acct_router.get("/read/extractors")(get_extractors)
        acct_router.get("/read/{name}")(execute_read)
        acct_router.get("/events")(stream_events)

        app.include_router(acct_router, prefix="/acct/{account_id}/v1")

    # ------------------------------------------------------------------
    # Account management routes (contract: docs/accounts-contract.md)
    # ------------------------------------------------------------------
    register_account_routes(app, dd, store, supervisor, verify_auth)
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
