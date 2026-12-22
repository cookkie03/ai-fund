"""Automatic backups: sets of every account database, control.db and master.key, fewer as they get older."""

from __future__ import annotations

import json
import re
import shutil
import sqlite3
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

# Keep one copy every <first> for <second>. A new copy is made at the first interval.
KEEP = [
    (timedelta(hours=6), timedelta(days=2)),
    (timedelta(days=1), timedelta(days=14)),
    (timedelta(days=7), timedelta(days=60)),
    (timedelta(days=30), timedelta(days=365)),
]

NAME_FORMAT = "auto_%Y%m%dT%H%M%SZ"
# Only folders with exactly this name are ever deleted.
NAME_PATTERN = re.compile(r"auto_\d{8}T\d{6}Z")
PARTIAL = ".partial"


class BackupError(Exception):
    """The copy cannot be made or cannot be trusted."""


def list_sets(folder: Path) -> list[tuple[datetime, Path]]:
    """The complete automatic sets in `folder`, oldest first, with the time each was made."""
    if not folder.is_dir():
        return []
    sets = [p for p in folder.iterdir() if NAME_PATTERN.fullmatch(p.name) and p.is_dir() and not p.is_symlink()]
    return sorted((datetime.strptime(p.name, NAME_FORMAT).replace(tzinfo=UTC), p) for p in sets)


def copies_to_delete(times: list[datetime], now: datetime) -> list[datetime]:
    """The copies no rule of KEEP needs. The newest one is never in the list.

    Each rule cuts time into slots (a day, a week...) and keeps the oldest copy of each slot, so the
    copy chosen today is still the chosen one tomorrow.
    """
    if not times:
        return []
    keep = {max(times)}
    for every, period in KEEP:
        slots: dict[int, datetime] = {}
        for time in sorted(times):
            slots.setdefault(int(time.timestamp() // every.total_seconds()), time)
        keep.update(time for time in slots.values() if now - time <= period)
    return [time for time in times if time not in keep]


def _copy_database(source: Path, target: Path) -> None:
    """Copy a database that may be in use, then check the copy."""
    target.touch(mode=0o600)
    with closing(sqlite3.connect(source)) as live, closing(sqlite3.connect(target)) as copy:
        live.backup(copy)
        result = copy.execute("PRAGMA integrity_check").fetchone()[0]
    if result != "ok":
        raise BackupError(f"The copy of {source.name} is damaged: {result}")


def _check_key(copy: Path) -> None:
    """The copied key must open every secret in the copied control.db."""
    with closing(sqlite3.connect(copy / "control.db")) as control:
        secrets = [row[0] for row in control.execute("SELECT value_encrypted FROM account_secrets")]
    if not secrets:
        return
    try:
        key = Fernet((copy / "master.key").read_bytes())
        for secret in secrets:
            key.decrypt(secret)
    except (OSError, ValueError, InvalidToken) as exc:
        raise BackupError("master.key does not open the saved keys") from exc


def create_set(data_dir: Path, folder: Path, now: datetime) -> Path:
    """Make and check one set. It gets its final name only when it is complete and good."""
    earlier = list_sets(folder)
    known = json.loads((earlier[-1][1] / "manifest.json").read_text()) if earlier else {}

    originals = {"control.db": (data_dir / "control.db").resolve()}
    with closing(sqlite3.connect(originals["control.db"])) as control:
        for account_id, db_path in control.execute("SELECT id, db_path FROM accounts"):
            name = f"{account_id}.db"
            if Path(db_path).is_file():
                originals[name] = Path(db_path).resolve()
            elif name in known:
                raise BackupError(f"The database of account {account_id} is missing: {db_path}")
            # Otherwise the account was never started: it has no database yet.

    # A full disk would stop the engine too: leave at least as much free space as the copy takes.
    size = sum(p.stat().st_size for path in originals.values() for p in path.parent.glob(f"{path.name}*"))
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    if shutil.disk_usage(folder).free < 2 * size:
        raise BackupError(f"Not enough free space in {folder}")

    final = folder / now.astimezone(UTC).strftime(NAME_FORMAT)
    partial = final.with_name(final.name + PARTIAL)
    partial.mkdir(mode=0o700)
    for name, original in originals.items():
        _copy_database(original, partial / name)
    if (data_dir / "master.key").is_file():
        originals["master.key"] = (data_dir / "master.key").resolve()
        shutil.copyfile(originals["master.key"], partial / "master.key")
    (partial / "manifest.json").write_text(json.dumps({n: str(p) for n, p in originals.items()}, indent=2))
    for file in partial.iterdir():
        file.chmod(0o600)
    _check_key(partial)
    return partial.rename(final)


def back_up_and_thin(data_dir: Path, folder: Path, now: datetime) -> tuple[Path, list[str]]:
    """Make a new set and, only if it is good, delete those no longer needed. Returns it and the deleted names."""
    for leftover in folder.glob(f"auto_*{PARTIAL}"):
        if NAME_PATTERN.fullmatch(leftover.name.removesuffix(PARTIAL)):
            shutil.rmtree(leftover)
    new = create_set(data_dir, folder, now)
    sets = dict(list_sets(folder))
    deleted = []
    for time in copies_to_delete(list(sets), now):
        # Renamed first: a deletion stopped halfway must not look like a good set.
        shutil.rmtree(sets[time].rename(sets[time].with_name(sets[time].name + PARTIAL)))
        deleted.append(sets[time].name)
    return new, deleted
