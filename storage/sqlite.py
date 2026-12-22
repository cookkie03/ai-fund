"""Short-lived SQLite connections for the control-plane stores (auth, accounts)."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path


def make_private(db_path: Path) -> None:
    """Creates ``db_path`` if missing and lets only its owner read it, like the key that encrypts it."""
    db_path.touch(mode=0o600)
    db_path.chmod(0o600)


@contextmanager
def connect(db_path: Path) -> Iterator[sqlite3.Connection]:
    """Opens ``db_path`` with row access by name, commits on success and always closes."""
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        with conn:
            yield conn
    finally:
        conn.close()
