"""The thread that makes automatic backups for the whole data directory, whatever the accounts are doing."""

from __future__ import annotations

import logging
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING

from storage.backup_sets import KEEP, NAME_PATTERN, back_up_and_thin, list_sets

if TYPE_CHECKING:
    from runtime.supervisor import Supervisor

logger = logging.getLogger(__name__)

RETRY_AFTER = timedelta(hours=1)


class BackupLoop:
    """Makes a backup set when the newest one is old enough, and reports failures in the inbox."""

    def __init__(self, data_dir: Path, folder: Path, supervisor: Supervisor) -> None:
        self.data_dir = data_dir
        self.folder = folder
        self.supervisor = supervisor
        self.first_run_done = threading.Event()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True, name="backups")

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        """Ask the thread to end. A copy cut short stays `.partial` and the next run removes it."""
        self._stop.set()
        self._thread.join(timeout=5.0)

    def is_running(self) -> bool:
        return self._thread.is_alive()

    def _run(self) -> None:
        while not self._stop.is_set():
            wait = self.run_once(datetime.now(UTC))
            self.first_run_done.set()
            self._stop.wait(wait.total_seconds())

    def run_once(self, now: datetime) -> timedelta:
        """Make a copy if it is due. Returns how long to wait before the next check."""
        interval = KEEP[0][0]
        try:
            sets = list_sets(self.folder)
            if sets and now - sets[-1][0] < interval:
                return min(sets[-1][0] + interval - now, interval)
            new, _ = back_up_and_thin(self.data_dir, self.folder, now)
        except Exception as exc:
            logger.exception("Automatic backup failed")
            self._report_failure(exc)
            return RETRY_AFTER
        logger.info("Automatic backup made: %s", new)
        self._update_records(new)
        return interval

    def _update_records(self, new: Path) -> None:
        """Make the backup list of each running account match the sets that exist."""
        size = sum(file.stat().st_size for file in new.iterdir())
        existing = {path.name for _, path in list_sets(self.folder)}
        for db in self.supervisor.running_databases():
            try:
                with db.transaction():
                    db.insert_backup_record(new.name, size)
                    for record in db.list_backup_records(limit=1000):
                        if NAME_PATTERN.fullmatch(record["name"]) and record["name"] not in existing:
                            db.delete_backup_record(record["name"])
            except Exception:
                logger.exception("Backup list of %s not updated", db.path)

    def _report_failure(self, error: Exception) -> None:
        """One unread inbox message per account, until it is read."""
        for db in self.supervisor.running_databases():
            try:
                if not any(message["kind"] == "backup_error" for message in db.list_inbox(unread_only=True, limit=1000)):
                    db.add_inbox("backup_error", f"Automatic backup failed: {error}. Older copies are kept.")
            except Exception:
                logger.exception("Backup failure not reported in the inbox of %s", db.path)
