"""Authentication store: users, sessions, password hashing, reset file, internal CLI token.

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
import stat
import time
from collections.abc import Mapping
from contextlib import AbstractContextManager
from datetime import UTC, datetime, timedelta
from pathlib import Path

from storage.sqlite import connect

SESSION_COOKIE_NAME = "ta_session"
SESSION_TTL_DAYS = 30
SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 3600

LOGIN_FAILURE_LIMIT = 5
LOGIN_FAILURE_WINDOW = 60  # seconds

# In-memory login failure tracker: ip -> [timestamps]. Single process, single
# container: in-memory is sufficient and avoids a schema for failed attempts.
_login_failures: dict[str, list[float]] = {}


# ---------------------------------------------------------------------------
# Data directory
# ---------------------------------------------------------------------------

def data_dir(env: Mapping[str, str] | None | Path = None) -> Path:
    """Return the data directory.

    Image default is ``/data`` (set via ``TRADING_AGENT_DATA_DIR`` in the
    Dockerfile); local development falls back to ``./data`` relative to the
    working directory.  ``TRADING_AGENT_DB`` may still override the database
    *file* path (used by ``resolve_db_path`` for tests); it does not change the
    data directory itself.

    If ``env`` is a ``Path`` it is returned directly (used by tests and by
    ``create_app`` which already resolved the directory).
    """
    if isinstance(env, Path):
        return env
    env_map = os.environ if env is None else env
    explicit = (env_map.get("TRADING_AGENT_DATA_DIR") or "").strip()
    if explicit:
        return Path(explicit)
    return Path("./data")


def resolve_data_dir(path: Path | str | None = None) -> Path:
    """An explicit data directory as a Path, or the default one from :func:`data_dir`."""
    if isinstance(path, (Path, str)):
        return Path(path)
    return data_dir()


def control_db_path(env: Mapping[str, str] | None | Path = None) -> Path:
    return data_dir(env) / "control.db"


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
# Internal CLI token
# ---------------------------------------------------------------------------

def ensure_internal_token(env: Mapping[str, str] | None = None) -> str:
    """Generate (first start) or read the internal CLI bearer token.

    Stored with 0600 permissions at ``<data_dir>/internal-token``.  Never shown
    to the user; the CLI reads it when ``TRADING_AGENT_API_TOKEN`` is not set.
    """
    path = internal_token_path(env)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file():
        return path.read_text(encoding="utf-8").strip()
    token = secrets.token_urlsafe(32)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token)
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise
    os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)  # 0600
    return token


def read_internal_token(env: Mapping[str, str] | None = None) -> str | None:
    path = internal_token_path(env)
    if path.is_file():
        return path.read_text(encoding="utf-8").strip()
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

def login_attempts_allowed(ip: str) -> bool:
    now = time.time()
    window_start = now - LOGIN_FAILURE_WINDOW
    attempts = [t for t in _login_failures.get(ip, []) if t > window_start]
    return len(attempts) < LOGIN_FAILURE_LIMIT


def record_login_failure(ip: str) -> None:
    _login_failures.setdefault(ip, []).append(time.time())


def clear_login_failures(ip: str) -> None:
    _login_failures.pop(ip, None)
