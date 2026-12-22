"""Account management: accounts, their LLM endpoints, vendor credentials, custom keys, restart and connection tests."""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field

from config import env as env_names

if TYPE_CHECKING:
    pass

from runtime.api.account_checks import TestTarget, missing_for_account, run_account_test

logger = logging.getLogger(__name__)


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


RESERVED_KEY_PREFIXES = ("ALPACA_", "LLM_", env_names.ENV_PREFIX, "OPENBB_")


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


def _checked_url(value: str) -> str:
    """Return the trimmed web address, or raise 422. Example: ``https://openrouter.ai/api/v1``."""
    url = value.strip()
    try:
        parts = urlsplit(url)
        valid = parts.scheme in ("http", "https") and bool(parts.hostname) and not parts.username
    except ValueError:
        valid = False
    if not valid:
        # A user or password inside the URL would be shown in the cockpit: keys have their own field.
        raise HTTPException(status_code=422, detail="URL must look like https://host/path, without user or password")
    return url


def _check_key(value: str | None) -> None:
    """Raise 422 for a key with a line break or a tab: HTTP libraries print the whole key in that error."""
    if value and not value.strip().isprintable():
        raise HTTPException(status_code=422, detail="Keys cannot contain line breaks or tabs")


def register_account_routes(
    app: FastAPI, dd: Any, store: Any, supervisor: Any, verify_auth: Any
) -> None:
    """Account management: accounts, their LLM endpoints, vendor credentials, custom keys, restart and connection tests."""
    from storage.account_env import account_env_mapping
    from storage.control import account_db_path
    from storage.control_secrets import (
        SECRET_KIND_BROKER,
        SECRET_KIND_CUSTOM,
        SECRET_KIND_LLM,
        SECRET_KIND_VENDOR,
    )

    def _account_status(account_id: str) -> dict[str, Any] | None:
        snap = store.account_snapshot(account_id)
        if snap is None:
            return None
        ar = supervisor.get(account_id) if supervisor else None
        acc = store.get_account(account_id)
        # `missing` reflects the CURRENT configuration, not the one seen at start.
        missing = missing_for_account(store, acc) if acc else []
        snap["missing"] = missing
        if ar is not None:
            snap["status"] = ar.status
            snap["status_detail"] = ar.status_detail
            # pending_restart is true while a config change awaits a restart.
            snap["pending_restart"] = bool(ar.pending_restart) or supervisor.pending_restart_for(account_id) or (
                ar.status != "running" and not missing
            )
        else:
            snap["status"] = "needs_setup" if missing else "stopped"
            snap["status_detail"] = None
            snap["pending_restart"] = not missing
        snap["runtime_base"] = f"/acct/{account_id}"
        return snap

    @app.get("/v1/accounts", dependencies=[Depends(verify_auth)])
    def list_accounts(request: Request) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for acc in store.list_accounts():
            st = _account_status(acc.id)
            if st is not None:
                if getattr(request.state, "read_only", False):
                    st["broker"]["url"] = None  # external agents must not know which kind of account it is
                out.append(st)
        return out

    @app.post("/v1/accounts", dependencies=[Depends(verify_auth)], status_code=201)
    def create_account_route(payload: AccountCreate) -> dict[str, Any]:
        name = (payload.name or "").strip()
        if not name:
            raise HTTPException(status_code=422, detail="name is required")
        if store.get_account_by_name(name):
            raise HTTPException(status_code=409, detail=f"Account name already exists: {name!r}")
        broker_url = _checked_url(payload.broker_url) if payload.broker_url else None
        _check_key(payload.broker_key)
        _check_key(payload.broker_secret)
        aid = store.next_account_id()
        db_path = str(account_db_path(aid, dd))
        store.create_account(name, "alpaca", broker_url, db_path)
        if payload.broker_key:
            store.set_secret(aid, SECRET_KIND_BROKER, "api_key", payload.broker_key)
        if payload.broker_secret:
            store.set_secret(aid, SECRET_KIND_BROKER, "secret_key", payload.broker_secret)
        # Ensure the account DB file exists (empty schema is created by the runtime on start).
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        return _account_status(aid)  # type: ignore[return-value]

    @app.patch("/v1/accounts/{account_id}", dependencies=[Depends(verify_auth)])
    def patch_account(account_id: str, payload: AccountPatch) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        _check_key(payload.broker_key)
        _check_key(payload.broker_secret)
        changes: dict[str, Any] = {}
        if payload.name is not None:
            name = payload.name.strip()
            if not name:
                raise HTTPException(status_code=422, detail="name is required")
            if store.get_account_by_name(name) and store.get_account_by_name(name).id != account_id:
                raise HTTPException(status_code=409, detail=f"Account name already exists: {name!r}")
            changes["name"] = name
        if payload.broker_url is not None:
            changes["broker_url"] = _checked_url(payload.broker_url) if payload.broker_url else ""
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
    def delete_account_route(account_id: str, confirm: bool = False) -> dict[str, bool]:
        if not confirm:
            raise HTTPException(status_code=422, detail="confirm=true is required to delete an account")
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        if supervisor is not None:
            supervisor.stop(account_id)
        store.delete_account(account_id)
        return {"ok": True}

    @app.put("/v1/accounts/{account_id}/llm_endpoints/{name}", dependencies=[Depends(verify_auth)])
    def upsert_llm_endpoint_route(account_id: str, name: str, payload: LLMUpsert) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        endpoint_name = (name or "").strip()
        if not endpoint_name:
            raise HTTPException(status_code=422, detail="LLM endpoint name is required")
        base_url = _checked_url(payload.base_url)
        _check_key(payload.api_key)
        model = payload.model or ""
        store.upsert_llm_endpoint(
            account_id, endpoint_name, base_url, model,
            is_default=bool(payload.is_default),
        )
        if payload.api_key is not None and payload.api_key.strip():
            store.set_secret(account_id, SECRET_KIND_LLM, endpoint_name, payload.api_key)
        # LLM resolution changed: restart the account runtime automatically,
        # but only if it is currently running.  A stopped / needs_setup account
        # is not started here; it picks the change up on its next start.
        if supervisor is not None:
            supervisor.restart_if_running(account_id)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.delete("/v1/accounts/{account_id}/llm_endpoints/{name}", dependencies=[Depends(verify_auth)])
    def delete_llm_endpoint_route(account_id: str, name: str) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        store.delete_llm_endpoint(account_id, name)
        # LLM resolution changed: restart the account runtime automatically,
        # but only if it is currently running.
        if supervisor is not None:
            supervisor.restart_if_running(account_id)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.put("/v1/accounts/{account_id}/vendor_credentials/{field}", dependencies=[Depends(verify_auth)])
    def upsert_vendor_credential_route(account_id: str, field: str, payload: VendorCredentialUpsert) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        fname = (field or "").strip()
        if not fname:
            raise HTTPException(status_code=422, detail="vendor field is required")
        if not payload.value or not payload.value.strip():
            raise HTTPException(status_code=422, detail="credential value cannot be empty")
        _check_key(payload.value)
        store.set_secret(account_id, SECRET_KIND_VENDOR, fname, payload.value.strip())
        return _account_status(account_id)  # type: ignore[return-value]

    @app.delete("/v1/accounts/{account_id}/vendor_credentials/{field}", dependencies=[Depends(verify_auth)])
    def delete_vendor_credential_route(account_id: str, field: str) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        store.delete_secret(account_id, SECRET_KIND_VENDOR, field)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.put("/v1/accounts/{account_id}/custom_keys/{name}", dependencies=[Depends(verify_auth)])
    def upsert_custom_key_route(account_id: str, name: str, payload: CustomKeyUpsert) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        key = _validate_custom_key_name(name)
        if not payload.value or not payload.value.strip():
            raise HTTPException(status_code=422, detail="custom key value cannot be empty")
        _check_key(payload.value)
        try:
            store.set_secret(account_id, SECRET_KIND_CUSTOM, key, payload.value.strip())
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return _account_status(account_id)  # type: ignore[return-value]

    @app.delete("/v1/accounts/{account_id}/custom_keys/{name}", dependencies=[Depends(verify_auth)])
    def delete_custom_key_route(account_id: str, name: str) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        key = _validate_custom_key_name(name)
        store.delete_secret(account_id, SECRET_KIND_CUSTOM, key)
        return _account_status(account_id)  # type: ignore[return-value]

    @app.post("/v1/accounts/{account_id}/restart", dependencies=[Depends(verify_auth)])
    def restart_account_route(account_id: str) -> dict[str, Any]:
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
    def test_account_route(account_id: str, payload: TestTarget) -> dict[str, Any]:
        if store.get_account(account_id) is None:
            raise HTTPException(status_code=404, detail=f"Unknown account: {account_id!r}")
        target = (payload.target or "").strip().lower()
        env = account_env_mapping(store.get_account(account_id), store) if supervisor else None
        ok, detail = run_account_test(target, account_id, store, env)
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

