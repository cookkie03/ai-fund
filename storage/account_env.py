"""Building an account's environment mapping from the control store, and migrating the legacy single-account store."""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from config import env as env_names
from config.paths import LEGACY_DB_FILE, resolve_data_dir
from storage.control import ACCOUNT_ENV_KEYS, ACCOUNT_ENV_PREFIXES, AccountRow, ControlStore
from storage.control_secrets import (
    SECRET_KIND_BROKER,
    SECRET_KIND_CUSTOM,
    SECRET_KIND_LLM,
    SECRET_KIND_VENDOR,
)
from storage.secrets import runtime_env

logger = logging.getLogger(__name__)


def account_env_mapping(
    account: AccountRow,
    store: ControlStore,
    os_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Build the env mapping for an account.

    Starts from os.environ minus every account-scoped key (so a leftover .env
    never leaks into accounts), then overlays the account's own ALPACA_*,
    LLM_* (default endpoint), OPENBB_<FIELD> vendor credentials,
    AI_FUND_DB=db_path and AI_FUND_ACCOUNT_LABEL=name.
    """
    env_map = dict(os.environ if os_env is None else os_env)

    # Remove every account-scoped key so leftovers never leak.
    for key in list(env_map.keys()):
        if key in ACCOUNT_ENV_KEYS or key.startswith(ACCOUNT_ENV_PREFIXES):
            del env_map[key]

    # Account's own broker credentials.
    broker_key = store.get_secret(account.id, SECRET_KIND_BROKER, "api_key")
    broker_secret = store.get_secret(account.id, SECRET_KIND_BROKER, "secret_key")
    if broker_key:
        env_map["ALPACA_API_KEY"] = broker_key
    if broker_secret:
        env_map["ALPACA_SECRET_KEY"] = broker_secret
    if account.broker_url:
        env_map["ALPACA_TRADING_URL"] = account.broker_url

    # Account's own LLM default endpoint.
    default_llm = store.get_default_llm_endpoint(account.id)
    if default_llm:
        env_map["LLM_BASE_URL"] = default_llm["base_url"]
        env_map["LLM_MODEL"] = default_llm["model"]
        api_key = store.get_secret(account.id, SECRET_KIND_LLM, default_llm["name"])
        if api_key:
            env_map["LLM_API_KEY"] = api_key

    # The other endpoints are fallbacks, tried in order when the default one fails
    # (credit, rate limit, outage). Same secrecy as LLM_API_KEY: never logged.
    fallbacks = []
    for ep in store.list_llm_endpoints(account.id):
        if ep["is_default"]:
            continue
        fallbacks.append({
            "name": ep["name"],
            "base_url": ep["base_url"],
            "model": ep["model"] or "",
            "api_key": store.get_secret(account.id, SECRET_KIND_LLM, ep["name"]) or "",
        })
    if fallbacks:
        env_map["LLM_FALLBACKS"] = json.dumps(fallbacks)

    # Vendor credentials as OPENBB_<FIELD_UPPER>.
    vendor_rows = store.list_secret_last4(account.id)
    for r in vendor_rows:
        if r["kind"] == SECRET_KIND_VENDOR and r["set"]:
            value = store.get_secret(account.id, SECRET_KIND_VENDOR, r["name"])
            if value:
                env_map["OPENBB_" + r["name"].upper()] = value

    # Custom keys are exposed to the account runtime env under their own name
    # (never prefixed, never logged). Name validation at the API level guarantees
    # they cannot collide with the ALPACA_*, LLM_*, AI_FUND_* (and legacy TRADING_AGENT_*), OPENBB_*
    # account-scoped keys set above.
    for r in vendor_rows:
        if r["kind"] == SECRET_KIND_CUSTOM and r["set"]:
            value = store.get_secret(account.id, SECRET_KIND_CUSTOM, r["name"])
            if value:
                env_map[r["name"]] = value

    env_map[env_names.DB] = account.db_path
    env_map[env_names.ACCOUNT_LABEL] = account.name
    return env_map


def migrate_legacy_store(store: ControlStore, data_dir: Path | str | None = None) -> Any | None:
    """Adopts the legacy ``trading-agent.db`` as the first account, only once.

    If no accounts exist yet and ``<data_dir>/trading-agent.db`` exists, it creates
    the "Main" account by adopting that DB file and imports ONCE the broker
    and LLM values present in the process environment / old secrets store
    (``storage.secrets.runtime_env()``). After this operation the environment
    is no longer read for those values.
    """
    dd = resolve_data_dir(data_dir)
    legacy_db = dd / LEGACY_DB_FILE
    if not legacy_db.is_file():
        return None
    if store.list_accounts():
        return None  # already migrated / accounts already present

    env = runtime_env()

    # Broker values from the old environment / secrets store.
    broker_url = (env.get("ALPACA_TRADING_URL") or "").strip() or None
    api_key = (env.get("ALPACA_API_KEY") or "").strip()
    secret_key = (env.get("ALPACA_SECRET_KEY") or "").strip()

    account = store.create_account(
        "Main", "alpaca", broker_url, str(legacy_db.resolve())
    )

    if api_key:
        store.set_secret(account.id, SECRET_KIND_BROKER, "api_key", api_key)
    if secret_key:
        store.set_secret(account.id, SECRET_KIND_BROKER, "secret_key", secret_key)

    # LLM endpoint called with the host name (e.g. "openrouter").
    llm_base_url = (env.get("LLM_BASE_URL") or "").strip()
    llm_api_key = (env.get("LLM_API_KEY") or "").strip()
    llm_model = (env.get("LLM_MODEL") or "").strip()
    if llm_base_url:
        from urllib.parse import urlparse

        host = urlparse(llm_base_url).hostname or "llm"
        endpoint_name = host
        store.upsert_llm_endpoint(
            account.id, endpoint_name, llm_base_url, llm_model, is_default=True
        )
        if llm_api_key:
            store.set_secret(account.id, SECRET_KIND_LLM, endpoint_name, llm_api_key)

    logger.info(
        "First account migration: adopted %s as account %s (%s)",
        legacy_db,
        account.id,
        account.name,
    )
    return account
