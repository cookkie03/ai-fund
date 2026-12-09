"""Multi-account store in ``<data_dir>/control.db``.

Accounts, per-account encrypted secrets (broker keys, LLM API keys, vendor
credentials) and LLM endpoints live here next to the auth tables in
``control.db``.  Secrets are encrypted at rest with Fernet using a master key
generated at first use in ``<data_dir>/master.key`` (0600).

Secret values are never logged or returned: callers only ever see
``*_last4`` / ``*_set``.
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import stat
import threading
from collections.abc import Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet

from storage.auth import data_dir as _auth_data_dir
from storage.secrets import runtime_env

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
    "TRADING_AGENT_DB",
    "TRADING_AGENT_ACCOUNT_LABEL",
}

ACCOUNT_ENV_PREFIXES = ("OPENBB_",)

# Secret kinds stored in account_secrets.
SECRET_KIND_BROKER = "broker"
SECRET_KIND_LLM = "llm"
SECRET_KIND_VENDOR = "vendor"
SECRET_KIND_CUSTOM = "custom"


def _now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


# ---------------------------------------------------------------------------
# Master key (Fernet)
# ---------------------------------------------------------------------------

def master_key_path(data_dir: Path | str | None = None) -> Path:
    dd = _resolve_data_dir(data_dir)
    return dd / "master.key"


def load_or_create_master_key(data_dir: Path | str | None = None) -> bytes:
    """Return the Fernet master key, generating it at first use (0600)."""
    path = master_key_path(data_dir)
    if path.is_file():
        return path.read_bytes()
    key = Fernet.generate_key()
    dd = _resolve_data_dir(data_dir)
    dd.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(key.decode("utf-8"))
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise
    os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)  # 0600
    return key


def _fernet(data_dir: Path | str | None = None) -> Fernet:
    return Fernet(load_or_create_master_key(data_dir))


def _encrypt(value: str, data_dir: Path | str | None = None) -> bytes:
    return _fernet(data_dir).encrypt(value.encode("utf-8"))


def _decrypt(token: bytes, data_dir: Path | str | None = None) -> str:
    return _fernet(data_dir).decrypt(token).decode("utf-8")


def _last4(value: str | None) -> str | None:
    if not value:
        return None
    return value[-4:] if len(value) >= 4 else "****"


# ---------------------------------------------------------------------------
# Data directory resolution
# ---------------------------------------------------------------------------

def _resolve_data_dir(data_dir: Path | str | None = None) -> Path:
    if isinstance(data_dir, (Path, str)):
        return Path(data_dir)
    return _auth_data_dir()


def control_db_path(data_dir: Path | str | None = None) -> Path:
    """Path to control.db (the same file auth.py uses)."""
    dd = _resolve_data_dir(data_dir)
    return dd / "control.db"


def accounts_dir(data_dir: Path | str | None = None) -> Path:
    """Directory holding per-account office databases."""
    dd = _resolve_data_dir(data_dir)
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


class ControlStore:
    """Encrypted per-account configuration store backed by control.db."""

    def __init__(self, data_dir: Path | str | None = None) -> None:
        self.data_dir = _resolve_data_dir(data_dir)
        self.db_path = self.data_dir / "control.db"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_db()

    # -- connection -------------------------------------------------------

    @contextmanager
    def _connect(self):
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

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

    def _next_account_id(self, conn: sqlite3.Connection) -> str:
        max_n = 0
        for row in conn.execute("SELECT id FROM accounts WHERE id LIKE ?", (ACCOUNT_ID_PREFIX + "%",)):
            rid = row["id"]
            try:
                n = int(rid[len(ACCOUNT_ID_PREFIX):])
            except (ValueError, TypeError):
                continue
            if n > max_n:
                max_n = n
        return f"{ACCOUNT_ID_PREFIX}{max_n + 1}"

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
                aid = self._next_account_id(conn)
                now = _now()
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

    def set_secret(
        self,
        account_id: str,
        kind: str,
        name: str,
        value: str,
    ) -> dict[str, str]:
        """Encrypt and store a secret value.  Returns {name, last4}."""
        if not value or not value.strip():
            raise ValueError("Secret value cannot be empty")
        value = value.strip()
        enc = _encrypt(value, self.data_dir)
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO account_secrets (account_id, kind, name, value_encrypted, updated_ts)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(account_id, kind, name) DO UPDATE SET
                        value_encrypted = excluded.value_encrypted,
                        updated_ts = excluded.updated_ts
                    """,
                    (account_id, kind, name, enc, _now()),
                )
                # LLM key changes alter LLM resolution: bump config_version.
                if kind == SECRET_KIND_LLM:
                    conn.execute(
                        "UPDATE accounts SET config_version = config_version + 1 WHERE id = ?",
                        (account_id,),
                    )
                conn.commit()
        return {"name": name, "last4": _last4(value)}

    def get_secret(self, account_id: str, kind: str, name: str) -> str | None:
        """Decrypt and return a secret value.  Internal use only; never logged."""
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT value_encrypted FROM account_secrets
                WHERE account_id = ? AND kind = ? AND name = ?
                """,
                (account_id, kind, name),
            ).fetchone()
        if not row:
            return None
        return _decrypt(row["value_encrypted"], self.data_dir)

    def delete_secret(self, account_id: str, kind: str, name: str) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    DELETE FROM account_secrets
                    WHERE account_id = ? AND kind = ? AND name = ?
                    """,
                    (account_id, kind, name),
                )
                conn.commit()

    def list_secret_last4(self, account_id: str) -> list[dict[str, Any]]:
        """Return last4 / set status for every secret of an account (no values)."""
        out: list[dict[str, Any]] = []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT kind, name, value_encrypted, updated_ts FROM account_secrets
                WHERE account_id = ? ORDER BY kind, name
                """,
                (account_id,),
            ).fetchall()
        for r in rows:
            try:
                value = _decrypt(r["value_encrypted"], self.data_dir)
                out.append({
                    "kind": r["kind"],
                    "name": r["name"],
                    "set": True,
                    "last4": _last4(value),
                    "updated_ts": r["updated_ts"],
                })
            except Exception:
                # Corrupt/undecryptable: report as set but undecryptable.
                out.append({
                    "kind": r["kind"],
                    "name": r["name"],
                    "set": True,
                    "last4": None,
                    "updated_ts": r["updated_ts"],
                })
        return out

    # -- LLM endpoints ----------------------------------------------------

    def upsert_llm_endpoint(
        self,
        account_id: str,
        name: str,
        base_url: str,
        model: str,
        is_default: bool = False,
    ) -> None:
        with self._lock:
            with self._connect() as conn:
                row = conn.execute("SELECT 1 FROM accounts WHERE id = ?", (account_id,)).fetchone()
                if not row:
                    raise ValueError(f"Unknown account: {account_id!r}")
                if is_default:
                    conn.execute(
                        "UPDATE llm_endpoints SET is_default = 0 WHERE account_id = ?",
                        (account_id,),
                    )
                conn.execute(
                    """
                    INSERT INTO llm_endpoints (account_id, name, base_url, model, is_default)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(account_id, name) DO UPDATE SET
                        base_url = excluded.base_url,
                        model = excluded.model,
                        is_default = excluded.is_default
                    """,
                    (account_id, name, base_url, model, 1 if is_default else 0),
                )
                # Ensure exactly one default when endpoints exist.
                if not is_default:
                    count = conn.execute(
                        "SELECT COUNT(*) AS c FROM llm_endpoints WHERE account_id = ? AND is_default = 1",
                        (account_id,),
                    ).fetchone()["c"]
                    if count == 0:
                        any_row = conn.execute(
                            "SELECT name FROM llm_endpoints WHERE account_id = ? LIMIT 1",
                            (account_id,),
                        ).fetchone()
                        if any_row:
                            conn.execute(
                                "UPDATE llm_endpoints SET is_default = 1 WHERE account_id = ? AND name = ?",
                                (account_id, any_row["name"]),
                            )
                # LLM resolution changed: bump config_version so the supervisor restarts.
                conn.execute(
                    "UPDATE accounts SET config_version = config_version + 1 WHERE id = ?",
                    (account_id,),
                )
                conn.commit()

    def delete_llm_endpoint(self, account_id: str, name: str) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    "DELETE FROM llm_endpoints WHERE account_id = ? AND name = ?",
                    (account_id, name),
                )
                # Re-establish a default if needed.
                count = conn.execute(
                    "SELECT COUNT(*) AS c FROM llm_endpoints WHERE account_id = ? AND is_default = 1",
                    (account_id,),
                ).fetchone()["c"]
                if count == 0:
                    any_row = conn.execute(
                        "SELECT name FROM llm_endpoints WHERE account_id = ? LIMIT 1",
                        (account_id,),
                    ).fetchone()
                    if any_row:
                        conn.execute(
                            "UPDATE llm_endpoints SET is_default = 1 WHERE account_id = ? AND name = ?",
                            (account_id, any_row["name"]),
                        )
                # LLM resolution changed: bump config_version so the supervisor restarts.
                conn.execute(
                    "UPDATE accounts SET config_version = config_version + 1 WHERE id = ?",
                    (account_id,),
                )
                conn.commit()

    def list_llm_endpoints(self, account_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT name, base_url, model, is_default FROM llm_endpoints
                WHERE account_id = ? ORDER BY is_default DESC, name
                """,
                (account_id,),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_default_llm_endpoint(self, account_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT name, base_url, model, is_default FROM llm_endpoints
                WHERE account_id = ? AND is_default = 1 LIMIT 1
                """,
                (account_id,),
            ).fetchone()
        return dict(row) if row else None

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
                "key_last4": _last4(broker_key),
                "secret_set": bool(broker_secret),
            },
            "llm_endpoints": [
                {
                    "name": e["name"],
                    "base_url": e["base_url"],
                    "model": e["model"],
                    "key_last4": _last4(self.get_secret(account_id, SECRET_KIND_LLM, e["name"])),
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

def account_env_mapping(
    account: AccountRow,
    store: ControlStore,
    os_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Build the env mapping for an account.

    Starts from os.environ minus every account-scoped key (so a leftover .env
    never leaks into accounts), then overlays the account's own ALPACA_*,
    LLM_* (default endpoint), OPENBB_<FIELD> vendor credentials,
    TRADING_AGENT_DB=db_path and TRADING_AGENT_ACCOUNT_LABEL=name.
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
    # they cannot collide with the ALPACA_*, LLM_*, TRADING_AGENT_*, OPENBB_*
    # account-scoped keys set above.
    for r in vendor_rows:
        if r["kind"] == SECRET_KIND_CUSTOM and r["set"]:
            value = store.get_secret(account.id, SECRET_KIND_CUSTOM, r["name"])
            if value:
                env_map[r["name"]] = value

    env_map["TRADING_AGENT_DB"] = account.db_path
    env_map["TRADING_AGENT_ACCOUNT_LABEL"] = account.name
    return env_map


def is_account_scoped_key(key: str) -> bool:
    """True if an env key is account-scoped and must be threaded per-account."""
    if key in ACCOUNT_ENV_KEYS:
        return True
    return key.startswith(ACCOUNT_ENV_PREFIXES)


# ---------------------------------------------------------------------------
# First-start migration (ADR 0007 point 10, amended 2026-12-06)
# ---------------------------------------------------------------------------

def migrate_legacy_store(store: ControlStore, data_dir: Path | str | None = None) -> Any | None:
    """Adopts the legacy ``trading-agent.db`` as the first account, only once.

    If no accounts exist yet and ``<data_dir>/trading-agent.db`` exists, it creates
    the "Main" account by adopting that DB file and imports ONCE the broker
    and LLM values present in the process environment / old secrets store
    (``storage.secrets.runtime_env()``). After this operation the environment
    is no longer read for those values.
    """
    dd = _resolve_data_dir(data_dir)
    legacy_db = dd / "trading-agent.db"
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

