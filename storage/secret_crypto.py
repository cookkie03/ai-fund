"""The per-installation master key and the symmetric encryption of stored secrets."""

from __future__ import annotations

import os
import stat
from pathlib import Path

from cryptography.fernet import Fernet

from config.paths import resolve_data_dir


def master_key_path(data_dir: Path | str | None = None) -> Path:
    dd = resolve_data_dir(data_dir)
    return dd / "master.key"


def load_or_create_master_key(data_dir: Path | str | None = None) -> bytes:
    """Return the Fernet master key, generating it at first use (0600)."""
    path = master_key_path(data_dir)
    if path.is_file():
        return path.read_bytes()
    key = Fernet.generate_key()
    dd = resolve_data_dir(data_dir)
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


def fernet(data_dir: Path | str | None = None) -> Fernet:
    return Fernet(load_or_create_master_key(data_dir))


def encrypt_secret(value: str, data_dir: Path | str | None = None) -> bytes:
    return fernet(data_dir).encrypt(value.encode("utf-8"))


def decrypt_secret(token: bytes, data_dir: Path | str | None = None) -> str:
    return fernet(data_dir).decrypt(token).decode("utf-8")


def last4(value: str | None) -> str | None:
    if not value:
        return None
    return value[-4:] if len(value) >= 4 else "****"
