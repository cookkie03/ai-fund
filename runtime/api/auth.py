"""Session cookie middleware, liveness probe and the password login/setup/logout routes."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from storage.auth import (
    SESSION_COOKIE_NAME,
    SESSION_TTL_SECONDS,
    clear_login_failures,
    start_login_attempt,
)

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


def _from_another_site(request: Request) -> bool:
    """True when a page on another address or port sent this request (CSRF).

    Browsers add ``Origin`` to every request that can change something; programs do not send it.
    """
    origin = request.headers.get("origin")
    return origin is not None and urlsplit(origin).netloc != request.headers.get("host")


def register_auth_routes(app: FastAPI, auth_store: Any) -> None:
    """Session cookie middleware, liveness probe and the password login/setup/logout routes."""
    @app.middleware("http")
    async def session_cookie_middleware(request: Request, call_next):
        if request.method != "GET" and _from_another_site(request):
            return JSONResponse({"detail": "Request from another website refused"}, status_code=403)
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

    @app.get("/healthz")
    def get_healthz() -> dict[str, str]:
        return {"ok": "true"}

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
        if not start_login_attempt(client_ip):
            raise HTTPException(status_code=429, detail="Too many login attempts")
        password = str(payload.get("password", ""))
        if not auth_store.verify_password(password):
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

