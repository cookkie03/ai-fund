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
import re
import secrets
import sqlite3
import stat
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from storage.control import ControlStore

SESSION_COOKIE_NAME = "ta_session"
SESSION_TTL_DAYS = 30
SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 3600

LOGIN_FAILURE_LIMIT = 5
LOGIN_FAILURE_WINDOW = 60  # seconds

# In-memory login failure tracker: ip -> [timestamps]. Single process, single
# container: in-memory is sufficient and avoids a schema for failed attempts.
_login_failures: dict[str, list[float]] = {}

USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,40}$")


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

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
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
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY,
                    username TEXT NOT NULL UNIQUE,
                    password_hash TEXT NOT NULL,
                    password_salt TEXT NOT NULL,
                    account_id TEXT,
                    created_at TEXT NOT NULL
                )
                """
            )
            # Migration: add account_id column if missing (idempotent)
            cols = {r[1] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
            if "account_id" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN account_id TEXT")
                conn.commit()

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

    # -- migration -----------------------------------------------------------

    def migrate_existing_users_to_first_account(self, control_store: ControlStore) -> None:
        """Bind existing users without account_id to the first account (lowest id).

        This is called at startup from create_app when there are users but no
        account_id set on them. The first account is the one with the lowest
        numeric suffix (acc_1, acc_2, ...).
        """
        accounts = control_store.list_accounts()
        if not accounts:
            return
        # Find first account by id suffix (acc_1, acc_2, ...)
        first_account = min(accounts, key=lambda a: int(a.id[len("acc_"):]) if a.id.startswith("acc_") else 999999)
        with self._connect() as conn:
            conn.execute(
                "UPDATE users SET account_id = ? WHERE account_id IS NULL OR account_id = ''",
                (first_account.id,),
            )
            conn.commit()

    # -- user management -----------------------------------------------------

    def create_user(
        self,
        username: str,
        password: str,
        account_id: str,
    ) -> int:
        """Create a new user bound to an account.

        Returns the new user's id. Raises ValueError if username exists.
        """
        normalized = username.lower()
        if not USERNAME_RE.match(normalized):
            raise ValueError("Invalid username: 3-40 chars, letters, digits, underscore, dot, hyphen")
        hash_hex, salt_hex = hash_password(password)
        now = datetime.now(UTC).isoformat()
        with self._connect() as conn:
            # Case-insensitive unique check
            existing = conn.execute("SELECT 1 FROM users WHERE LOWER(username) = ?", (normalized,)).fetchone()
            if existing:
                raise ValueError("Username already exists")
            cursor = conn.execute(
                "INSERT INTO users (username, password_hash, password_salt, account_id, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (normalized, hash_hex, salt_hex, account_id, now),
            )
            conn.commit()
            return cursor.lastrowid

    def get_user_by_username(self, username: str) -> dict | None:
        """Get user by username (case-insensitive). Returns dict with id, username, password_hash, password_salt, account_id."""
        normalized = username.lower()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id, username, password_hash, password_salt, account_id FROM users WHERE LOWER(username) = ?",
                (normalized,),
            ).fetchone()
        return dict(row) if row else None

    def get_user(self, user_id: int) -> dict | None:
        """Get user by id."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id, username, password_hash, password_salt, account_id FROM users WHERE id = ?",
                (user_id,),
            ).fetchone()
        return dict(row) if row else None

    def verify_user_password(self, username: str, password: str) -> tuple[int, str] | None:
        """Verify password for a username. Returns (user_id, account_id) if valid, None otherwise."""
        user = self.get_user_by_username(username)
        if not user:
            return None
        if not verify_password(password, user["password_hash"], user["password_salt"]):
            return None
        return user["id"], user["account_id"] or ""

    def change_password(self, user_id: int, current_password: str, new_password: str) -> bool:
        """Change password for a user. Returns True if successful, False if current password wrong."""
        user = self.get_user(user_id)
        if not user:
            return False
        if not verify_password(current_password, user["password_hash"], user["password_salt"]):
            return False
        hash_hex, salt_hex = hash_password(new_password)
        with self._connect() as conn:
            conn.execute(
                "UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?",
                (hash_hex, salt_hex, user_id),
            )
            conn.commit()
        return True

    # -- password (backward compatibility) -----------------------------------

    def has_password(self) -> bool:
        """Return True if at least one user exists."""
        with self._connect() as conn:
            row = conn.execute("SELECT 1 FROM users LIMIT 1").fetchone()
            return row is not None

    def verify_password(self, password: str) -> bool:
        """Verify password for the first user (backward compat)."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT password_hash, password_salt FROM users LIMIT 1"
            ).fetchone()
            if not row:
                return False
            return verify_password(password, row["password_hash"], row["password_salt"])

    def create_password(self, password: str) -> None:
        """Create the first user as 'admin' (backward compat)."""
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
        """Delete all users and all sessions (used by the reset flow)."""
        with self._connect() as conn:
            conn.execute("DELETE FROM users")
            conn.execute("DELETE FROM sessions")
            conn.commit()

    def get_user_id(self) -> int | None:
        """Get the first user's id (backward compat)."""
        with self._connect() as conn:
            row = conn.execute("SELECT id FROM users LIMIT 1").fetchone()
            return row["id"] if row else None

    # -- sessions ------------------------------------------------------------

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
                "SELECT expires_at, user_id FROM sessions WHERE id = ?", (_session_key(session_id),)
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

    def get_session_user(self, session_id: str) -> dict | None:
        """Get user info for a session. Returns dict with id, username, account_id."""
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT u.id, u.username, u.account_id
                FROM sessions s
                JOIN users u ON s.user_id = u.id
                WHERE s.id = ?
                """,
                (_session_key(session_id),),
            ).fetchone()
        return dict(row) if row else None

    def delete_session(self, session_id: str) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM sessions WHERE id = ?", (_session_key(session_id),))
            conn.commit()

    def delete_sessions_for_user(self, user_id: int) -> None:
        """Delete all sessions for a user."""
        with self._connect() as conn:
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
            conn.commit()

    def delete_user(self, user_id: int) -> None:
        """Delete a user and their sessions."""
        with self._connect() as conn:
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
            conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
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