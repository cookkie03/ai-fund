"""Encrypted per-account secrets and the LLM endpoints that reference them."""

from __future__ import annotations

import logging
from typing import Any

from storage.secret_crypto import decrypt_secret, encrypt_secret, last4
from storage.timestamps import utc_now_iso

logger = logging.getLogger(__name__)

SECRET_KIND_BROKER = "broker"
SECRET_KIND_LLM = "llm"
SECRET_KIND_VENDOR = "vendor"
SECRET_KIND_CUSTOM = "custom"


class ControlSecretsMixin:
    """Encrypted per-account secrets and the LLM endpoints that reference them."""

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
        enc = encrypt_secret(value, self.data_dir)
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
                    (account_id, kind, name, enc, utc_now_iso()),
                )
                # The running account keeps the old key until it restarts.
                conn.execute(
                    "UPDATE accounts SET config_version = config_version + 1 WHERE id = ?",
                    (account_id,),
                )
                conn.commit()
        return {"name": name, "last4": last4(value)}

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
        return decrypt_secret(row["value_encrypted"], self.data_dir)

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
                conn.execute(
                    "UPDATE accounts SET config_version = config_version + 1 WHERE id = ?",
                    (account_id,),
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
                value = decrypt_secret(r["value_encrypted"], self.data_dir)
                out.append({
                    "kind": r["kind"],
                    "name": r["name"],
                    "set": True,
                    "last4": last4(value),
                    "updated_ts": r["updated_ts"],
                })
            except Exception as err:
                logger.warning("Stored secret undecryptable: %s", err)
                # Corrupt/undecryptable: report as set but undecryptable.
                out.append({
                    "kind": r["kind"],
                    "name": r["name"],
                    "set": True,
                    "last4": None,
                    "updated_ts": r["updated_ts"],
                })
        return out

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
