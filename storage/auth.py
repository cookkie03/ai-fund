"""Authentication store: users, sessions, password hashing, reset file, API tokens.

Persisted in a small SQLite file ``<data_dir>/control.db``.  The same file will
later hold multi-account data; this slice creates the ``users`` table (single
admin user) and a ``sessions`` table for cookie-based browser auth.

Passwords are hashed with ``hashlib.scrypt`` (stdlib strong KDF) using a
per-user salt, verified with ``hmac.compare_digest`` (constant time).  The
password and its hash are never logged or returned.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import sqlite3
import threading
import time
from collections.abc import Mapping
from contextlib import AbstractContextManager
from datetime import UTC, datetime, timedelta
from pathlib import Path

from config.paths import control_db_path, data_dir
from storage.sqlite import connect, make_private

SESSION_COOKIE_NAME = "ta_session"
SESSION_TTL_DAYS = 30
SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 3600

LOGIN_FAILURE_LIMIT = 5
LOGIN_FAILURE_WINDOW = 60  # seconds

# In-memory login failure tracker: ip -> [timestamps]. Single process, single
# container: in-memory is sufficient and avoids a schema for failed attempts.
_login_failures: dict[str, list[float]] = {}
_login_lock = threading.Lock()


# ---------------------------------------------------------------------------
# Internal API token
# ---------------------------------------------------------------------------

def internal_token_path(env: Mapping[str, str] | None | Path = None) -> Path:
    return data_dir(env) / "internal-token"


def reset_password_path(env: Mapping[str, str] | None | Path = None) -> Path:
    return data_dir(env) / "reset-password"


# ---------------------------------------------------------------------------
# Password hashing (scrypt, stdlib)
# ---------------------------------------------------------------------------

def hash_password(password: str) -> tuple[str, str]:
    """Hash ``password`` with scrypt + per-user salt.

    Returns ``(hash_hex, salt_hex)``.  Never return or log the password itself.
    """
    salt = secrets.token_bytes(16)
    pwd_hash = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=2**14,
        r=8,
        p=1,
        dklen=64,
    )
    return pwd_hash.hex(), salt.hex()


def verify_password(password: str, hash_hex: str, salt_hex: str) -> bool:
    """Constant-time verification of ``password`` against ``(hash_hex, salt_hex)``."""
    try:
        salt = bytes.fromhex(salt_hex)
    except ValueError:
        return False
    pwd_hash = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=2**14,
        r=8,
        p=1,
        dklen=64,
    )
    return hmac.compare_digest(pwd_hash.hex(), hash_hex)


# ---------------------------------------------------------------------------
# Auth store (SQLite)
# ---------------------------------------------------------------------------

class AuthStore:
    def __init__(self, db_path: Path | str) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        make_private(self.db_path)
        self._init_db()

    def _connect(self) -> AbstractContextManager[sqlite3.Connection]:
        return connect(self.db_path)

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY,
                    username TEXT NOT NULL UNIQUE,
                    password_hash TEXT NOT NULL,
                    password_salt TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    created_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    ip_address TEXT,
                    FOREIGN KEY (user_id) REFERENCES users(id)
                )
                """
            )
            conn.commit()

    # -- password -----------------------------------------------------------

    def has_password(self) -> bool:
        with self._connect() as conn:
            row = conn.execute("SELECT 1 FROM users LIMIT 1").fetchone()
            return row is not None

    def verify_password(self, password: str) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT password_hash, password_salt FROM users LIMIT 1"
            ).fetchone()
            if not row:
                return False
            return verify_password(password, row["password_hash"], row["password_salt"])

    def create_password(self, password: str) -> None:
        hash_hex, salt_hex = hash_password(password)
        now = datetime.now(UTC).isoformat()
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO users (username, password_hash, password_salt, created_at) "
                "VALUES (?, ?, ?, ?)",
                ("admin", hash_hex, salt_hex, now),
            )
            conn.commit()

    def delete_password(self) -> None:
        """Delete the password and all sessions (used by the reset flow)."""
        with self._connect() as conn:
            conn.execute("DELETE FROM users")
            conn.execute("DELETE FROM sessions")
            conn.commit()

    def get_user_id(self) -> int | None:
        with self._connect() as conn:
            row = conn.execute("SELECT id FROM users LIMIT 1").fetchone()
            return row["id"] if row else None

    # -- sessions -----------------------------------------------------------

    def create_session(self, user_id: int, ttl_days: int = SESSION_TTL_DAYS) -> str:
        session_id = secrets.token_urlsafe(32)
        now = datetime.now(UTC)
        expires = now + timedelta(days=ttl_days)
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO sessions (id, user_id, created_at, expires_at, ip_address) "
                "VALUES (?, ?, ?, ?, ?)",
                (_session_key(session_id), user_id, now.isoformat(), expires.isoformat(), None),
            )
            conn.commit()
        return session_id

    def validate_session(self, session_id: str) -> bool:
        """Return True if the session exists and is not expired.

        Sliding expiry: on success the session expiry is extended.
        """
        now = datetime.now(UTC)
        with self._connect() as conn:
            row = conn.execute(
                "SELECT expires_at FROM sessions WHERE id = ?", (_session_key(session_id),)
            ).fetchone()
            if not row:
                return False
            expires = datetime.fromisoformat(row["expires_at"])
            if expires <= now:
                conn.execute("DELETE FROM sessions WHERE id = ?", (_session_key(session_id),))
                return False
            new_expires = now + timedelta(days=SESSION_TTL_DAYS)
            conn.execute(
                "UPDATE sessions SET expires_at = ? WHERE id = ?",
                (new_expires.isoformat(), _session_key(session_id)),
            )
            conn.commit()
        return True

    def delete_session(self, session_id: str) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM sessions WHERE id = ?", (_session_key(session_id),))
            conn.commit()


def _session_key(session_id: str) -> str:
    """Sessions are stored by hash: a leaked control.db does not yield usable cookies."""
    return hashlib.sha256(session_id.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# API tokens: internal (CLI) and read-only (external agents)
# ---------------------------------------------------------------------------

def ensure_internal_token(env: Mapping[str, str] | None | Path = None) -> str:
    """The token that can do everything, for the CLI: created at first start, never shown to the user."""
    return _ensure_token_file(internal_token_path(env))


def ensure_read_only_token(env: Mapping[str, str] | None | Path = None) -> str:
    """The token for external agents, valid only for GET requests: created at first start."""
    return _ensure_token_file(data_dir(env) / "read-only-token")


def _ensure_token_file(path: Path) -> str:
    """Return the token stored in ``path``, creating the file (readable only by its owner) if needed."""
    token = path.read_text(encoding="utf-8").strip() if path.is_file() else ""
    if token:
        return token
    # Missing, or left empty by an interrupted write: an empty token must never be accepted.
    path.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(token)
    path.chmod(0o600)
    return token


def read_internal_token(env: Mapping[str, str] | None | Path = None) -> str | None:
    """The stored CLI token, or None when the engine never started in this data directory."""
    path = internal_token_path(env)
    if path.is_file():
        return path.read_text(encoding="utf-8").strip() or None
    return None


# ---------------------------------------------------------------------------
# Reset password flow
# ---------------------------------------------------------------------------

def handle_reset_password(env: Mapping[str, str] | None = None) -> bool:
    """If ``<data_dir>/reset-password`` exists, delete the password and all
    sessions, remove the file, and return True.  Otherwise return False."""
    path = reset_password_path(env)
    if not path.is_file():
        return False
    store = AuthStore(control_db_path(env))
    store.delete_password()
    try:
        path.unlink()
    except OSError:
        pass
    return True


# ---------------------------------------------------------------------------
# Login rate limiting (in-memory, per IP)
# ---------------------------------------------------------------------------

def start_login_attempt(ip: str) -> bool:
    """Count one login attempt from ``ip``; False when it has none left in the last minute.

    The attempt counts before the password is checked: many requests sent at once
    must not all pass the limit. A correct password clears the count.
    """
    now = time.time()
    with _login_lock:
        recent = [t for t in _login_failures.get(ip, []) if t > now - LOGIN_FAILURE_WINDOW]
        allowed = len(recent) < LOGIN_FAILURE_LIMIT
        if allowed:
            recent.append(now)
        _login_failures[ip] = recent
    return allowed


def clear_login_failures(ip: str) -> None:
    _login_failures.pop(ip, None)
