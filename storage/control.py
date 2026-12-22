"""Multi-account store in ``<data_dir>/control.db``.

Accounts, per-account encrypted secrets (broker keys, LLM API keys, vendor
credentials) and LLM endpoints live here next to the auth tables in
``control.db``.  Secrets are encrypted at rest with Fernet using a master key
generated at first use in ``<data_dir>/master.key`` (0600).

Secret values are never logged or returned: callers only ever see
``*last4`` / ``*_set``.
"""

from __future__ import annotations

import logging
import sqlite3
import threading
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from config import env as env_names
from config.paths import resolve_data_dir
from storage.control_secrets import (
    SECRET_KIND_BROKER,
    SECRET_KIND_CUSTOM,
    SECRET_KIND_LLM,
    SECRET_KIND_VENDOR,
    ControlSecretsMixin,
)
from storage.secret_crypto import last4
from storage.sqlite import connect
from storage.timestamps import utc_now_iso

logger = logging.getLogger(__name__)

ACCOUNT_ID_PREFIX = "acc_"

# Env keys that are account-scoped: they must never leak from os.environ into
# an account's env mapping.  They are set per-account instead.
ACCOUNT_ENV_KEYS = {
    "ALPACA_API_KEY",
    "ALPACA_SECRET_KEY",
    "ALPACA_TRADING_URL",
    "LLM_BASE_URL",
    "LLM_API_KEY",
    "LLM_MODEL",
    env_names.DB,
    env_names.ACCOUNT_LABEL,
    env_names.LEGACY_ENV_PREFIX + "DB",
    env_names.LEGACY_ENV_PREFIX + "ACCOUNT_LABEL",
}

ACCOUNT_ENV_PREFIXES = ("OPENBB_",)

# Secret kinds stored in account_secrets.


# ---------------------------------------------------------------------------
# Master key (Fernet)
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Data directory resolution
# ---------------------------------------------------------------------------

def accounts_dir(data_dir: Path | str | None = None) -> Path:
    """Directory holding per-account office databases."""
    dd = resolve_data_dir(data_dir)
    return dd / "accounts"


def account_db_path(account_id: str, data_dir: Path | str | None = None) -> Path:
    return accounts_dir(data_dir) / account_id / "office.db"


# ---------------------------------------------------------------------------
# Store
# ---------------------------------------------------------------------------

@dataclass
class AccountRow:
    id: str
    name: str
    broker_kind: str | None
    broker_url: str | None
    db_path: str
    created_at: str
    config_version: int


class ControlStore(ControlSecretsMixin):
    """Encrypted per-account configuration store backed by control.db."""

    def __init__(self, data_dir: Path | str | None = None) -> None:
        self.data_dir = resolve_data_dir(data_dir)
        self.db_path = self.data_dir / "control.db"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_db()

    # -- connection -------------------------------------------------------

    def _connect(self) -> AbstractContextManager[sqlite3.Connection]:
        return connect(self.db_path)

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS accounts (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL UNIQUE,
                    broker_kind TEXT,
                    broker_url TEXT,
                    db_path TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    config_version INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS account_secrets (
                    account_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    name TEXT NOT NULL,
                    value_encrypted BLOB NOT NULL,
                    updated_ts TEXT NOT NULL,
                    PRIMARY KEY (account_id, kind, name),
                    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS llm_endpoints (
                    account_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    base_url TEXT NOT NULL,
                    model TEXT NOT NULL,
                    is_default INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (account_id, name),
                    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
                )
                """
            )
            conn.commit()

    # -- accounts ---------------------------------------------------------

    def next_account_id(self) -> str:
        """The first unused id after the highest one, for example ``acc_3``.

        Deleting an account keeps its folder on disk: skip it, or a new account would open
        the orders and trades of the deleted one.
        """
        numbers = [int(a.id.removeprefix(ACCOUNT_ID_PREFIX)) for a in self.list_accounts()]
        number = max(numbers, default=0) + 1
        while (accounts_dir(self.data_dir) / f"{ACCOUNT_ID_PREFIX}{number}").exists():
            number += 1
        return f"{ACCOUNT_ID_PREFIX}{number}"

    def list_accounts(self) -> list[AccountRow]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, name, broker_kind, broker_url, db_path, created_at, config_version
                FROM accounts ORDER BY created_at
                """
            ).fetchall()
        return [AccountRow(**dict(r)) for r in rows]

    def get_account(self, account_id: str) -> AccountRow | None:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT id, name, broker_kind, broker_url, db_path, created_at, config_version
                FROM accounts WHERE id = ?
                """,
                (account_id,),
            ).fetchone()
        return AccountRow(**dict(row)) if row else None

    def get_account_by_name(self, name: str) -> AccountRow | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id, name, broker_kind, broker_url, db_path, created_at, config_version "
                "FROM accounts WHERE name = ?",
                (name,),
            ).fetchone()
        return AccountRow(**dict(row)) if row else None

    def create_account(
        self,
        name: str,
        broker_kind: str,
        broker_url: str | None,
        db_path: str,
    ) -> AccountRow:
        with self._lock:
            with self._connect() as conn:
                if self.get_account_by_name(name):
                    raise ValueError(f"Account name already exists: {name!r}")
                aid = self.next_account_id()
                now = utc_now_iso()
                conn.execute(
                    """
                    INSERT INTO accounts (id, name, broker_kind, broker_url, db_path, created_at, config_version)
                    VALUES (?, ?, ?, ?, ?, ?, 0)
                    """,
                    (aid, name, broker_kind, broker_url, db_path, now),
                )
                conn.commit()
        return self.get_account(aid)  # type: ignore[return-value]

    def update_account(
        self,
        account_id: str,
        *,
        name: str | None = None,
        broker_kind: str | None = None,
        broker_url: str | None = None,
    ) -> AccountRow:
        with self._lock:
            with self._connect() as conn:
                row = conn.execute("SELECT id, name FROM accounts WHERE id = ?", (account_id,)).fetchone()
                if not row:
                    raise ValueError(f"Unknown account: {account_id!r}")
                if name is not None and name != row["name"]:
                    existing = conn.execute(
                        "SELECT 1 FROM accounts WHERE name = ? AND id <> ?", (name, account_id)
                    ).fetchone()
                    if existing:
                        raise ValueError(f"Account name already exists: {name!r}")
                fields = []
                params: list[Any] = []
                if name is not None:
                    fields.append("name = ?")
                    params.append(name)
                if broker_kind is not None:
                    fields.append("broker_kind = ?")
                    params.append(broker_kind)
                if broker_url is not None:
                    fields.append("broker_url = ?")
                    params.append(broker_url)
                if fields:
                    params.append(account_id)
                    conn.execute(
                        f"UPDATE accounts SET {', '.join(fields)}, config_version = config_version + 1 WHERE id = ?",
                        params,
                    )
                    conn.commit()
        return self.get_account(account_id)  # type: ignore[return-value]

    def bump_config_version(self, account_id: str) -> None:
        """Bump ``config_version`` so the supervisor restarts the account runtime."""
        with self._lock:
            with self._connect() as conn:
                row = conn.execute("SELECT 1 FROM accounts WHERE id = ?", (account_id,)).fetchone()
                if not row:
                    raise ValueError(f"Unknown account: {account_id!r}")
                conn.execute(
                    "UPDATE accounts SET config_version = config_version + 1 WHERE id = ?",
                    (account_id,),
                )
                conn.commit()

    def delete_account(self, account_id: str) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))
                conn.commit()

    # -- secrets ----------------------------------------------------------

    # -- LLM endpoints ----------------------------------------------------

    # -- account snapshot for the contract --------------------------------

    def account_snapshot(self, account_id: str) -> dict[str, Any] | None:
        """Build the contract Account object (minus running status)."""
        acc = self.get_account(account_id)
        if not acc:
            return None
        broker_key = self.get_secret(account_id, SECRET_KIND_BROKER, "api_key")
        broker_secret = self.get_secret(account_id, SECRET_KIND_BROKER, "secret_key")
        endpoints = self.list_llm_endpoints(account_id)
        vendor_rows = self.list_secret_last4(account_id)
        vendor_creds = [
            {
                "field": r["name"],
                "vendor": self._vendor_for_field(r["name"]),
                "last4": r["last4"],
            }
            for r in vendor_rows
            if r["kind"] == SECRET_KIND_VENDOR
        ]
        return {
            "id": acc.id,
            "name": acc.name,
            "broker": {
                "kind": acc.broker_kind,
                "url": acc.broker_url,
                "key_last4": last4(broker_key),
                "secret_set": bool(broker_secret),
            },
            "llm_endpoints": [
                {
                    "name": e["name"],
                    "base_url": e["base_url"],
                    "model": e["model"],
                    "key_last4": last4(self.get_secret(account_id, SECRET_KIND_LLM, e["name"])),
                    "is_default": bool(e["is_default"]),
                }
                for e in endpoints
            ],
            "vendor_credentials": vendor_creds,
            "custom_keys": [
                {"name": r["name"], "last4": r["last4"]}
                for r in vendor_rows
                if r["kind"] == SECRET_KIND_CUSTOM
            ],
            "created_at": acc.created_at,
        }

    @staticmethod
    def _vendor_for_field(field: str) -> str:
        lowered = field.lower()
        # OPENBB_FMP_API_KEY -> fmp ; field names are <provider>_<...>
        if lowered.startswith("openbb_"):
            lowered = lowered[len("openbb_"):]
        # Take the leading provider token.
        parts = lowered.split("_", 1)
        return parts[0] if parts else lowered


# ---------------------------------------------------------------------------
# Account -> env mapping
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# First-start migration (ADR 0007 point 10, amended 2026-12-06)
# ---------------------------------------------------------------------------

