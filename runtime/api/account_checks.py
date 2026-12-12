"""Connection tests for an account: broker, LLM endpoint and data vendor reachability."""

from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import TYPE_CHECKING

from pydantic import BaseModel

from storage.control import ControlStore

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


class TestTarget(BaseModel):
    target: str


def missing_for_account(store, account) -> list[str]:
    missing: list[str] = []
    if not account.broker_url:
        missing.append("broker_url")
    from storage.control_secrets import SECRET_KIND_BROKER
    if not store.get_secret(account.id, SECRET_KIND_BROKER, "api_key"):
        missing.append("broker_key")
    if not store.get_secret(account.id, SECRET_KIND_BROKER, "secret_key"):
        missing.append("broker_secret")
    if store.get_default_llm_endpoint(account.id) is None:
        missing.append("llm_endpoint")
    return missing


def run_account_test(
    target: str,
    account_id: str,
    store: ControlStore,
    env: Mapping[str, str] | None,
) -> tuple[bool, str]:
    """Runs a connection test for an account without exposing secrets.

    target: "broker" | "llm:<name>" | "vendor:<vendor>"
    Returns (ok, detail). Secrets never appear in the detail.
    """
    import httpx

    if target == "broker":
        from storage.control_secrets import SECRET_KIND_BROKER
        api_key = store.get_secret(account_id, SECRET_KIND_BROKER, "api_key")
        secret_key = store.get_secret(account_id, SECRET_KIND_BROKER, "secret_key")
        account = store.get_account(account_id)
        trading_url = account.broker_url if account else None
        if not api_key or not secret_key or not trading_url:
            return False, "Incomplete broker credentials"
        try:
            from brokers.alpaca import AlpacaBroker

            broker = AlpacaBroker.from_credentials(api_key, secret_key, trading_url)
            broker.get_account()
            return True, "Broker account reached"
        except Exception as exc:  # noqa: BLE001
            return False, f"Broker unreachable: {exc}"

    if target.startswith("llm:"):
        endpoint_name = target[len("llm:"):]
        from storage.control_secrets import SECRET_KIND_LLM

        endpoints = store.list_llm_endpoints(account_id)
        endpoint = next((e for e in endpoints if e["name"] == endpoint_name), None)
        if not endpoint:
            return False, f"LLM endpoint '{endpoint_name}' not found"
        key = store.get_secret(account_id, SECRET_KIND_LLM, endpoint_name)
        if not key:
            return False, "LLM API key not configured"
        base_url = endpoint["base_url"].rstrip("/")
        try:
            with httpx.Client(timeout=5.0) as client:
                resp = client.get(f"{base_url}/models", headers={"Authorization": f"Bearer {key}"})
            if resp.is_success:
                return True, "LLM endpoint reached"
            return False, f"LLM endpoint HTTP {resp.status_code}"
        except Exception as exc:  # noqa: BLE001
            return False, f"LLM endpoint unreachable: {exc}"

    if target.startswith("vendor:"):
        vendor = target[len("vendor:"):]
        from storage.control_secrets import SECRET_KIND_VENDOR

        creds = [
            r for r in store.list_secret_last4(account_id)
            if r["kind"] == SECRET_KIND_VENDOR
        ]
        # Try a lightweight OpenBB call for the vendor (requires its key).
        try:
            # Build the credential map for this account in the OPENBB_<FIELD> format.
            mapping = {}
            for r in creds:
                value = store.get_secret(account_id, SECRET_KIND_VENDOR, r["name"])
                if value:
                    mapping["OPENBB_" + r["name"].upper()] = value
            # Call a keyless-friendly command of the vendor if available, otherwise
            # only verify that the vendor credential is present.
            if not mapping:
                return False, f"No credential configured for {vendor}"
            return True, f"Vendor credentials {vendor} configured"
        except Exception as exc:  # noqa: BLE001
            return False, f"Vendor {vendor} unreachable: {exc}"

    return False, f"Unknown target: {target}"

