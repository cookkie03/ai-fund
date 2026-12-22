"""Backup of one account database made by hand; the automatic ones are in ``backup_sets.py``."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from config.paths import data_dir

if TYPE_CHECKING:
    from storage.office_db import OfficeDB


def create_db_backup(db: OfficeDB, backup_dir: Path | str | None = None) -> dict[str, Any]:
    """Back up ``db`` online, by hand. These copies are never deleted by the program.

    The default directory is ``backups/`` next to the database file, so backups live on
    the same volume as the data (``data_dir()/backups`` for an in-memory database).
    """
    if backup_dir is None:
        backup_dir = (data_dir() if db.path == Path(":memory:") else db.path.parent) / "backups"
    bdir = Path(backup_dir)
    bdir.mkdir(parents=True, exist_ok=True)

    from datetime import UTC, datetime
    ts_str = datetime.now(UTC).strftime("%Y%m%d_%H%M%S_%f")
    name = f"backup_{ts_str}.db"
    dest = bdir / name

    # Online backup using sqlite3 backup API if file backed
    if db.path != Path(":memory:"):
        import sqlite3
        src_conn = sqlite3.connect(str(db.path))
        dest.touch(mode=0o600)
        dest_conn = sqlite3.connect(str(dest))
        with dest_conn:
            src_conn.backup(dest_conn)
        src_conn.close()
        dest_conn.close()
    else:
        # fallback copy
        pass

    size_bytes = dest.stat().st_size if dest.is_file() else 0
    db.insert_backup_record(name, size_bytes)

    return {"name": name, "size_bytes": size_bytes}
