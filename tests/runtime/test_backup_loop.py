"""The backup loop: when it copies, what the cockpit sees, and what happens on failure."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from config.paths import backup_dir
from runtime.backup_loop import RETRY_AFTER, BackupLoop
from storage.backup import create_db_backup
from storage.backup_sets import list_sets
from storage.control import ControlStore
from storage.office_db import OfficeDB

NOW = datetime(2026, 12, 22, 12, 0, tzinfo=UTC)


class FakeSupervisor:
    def __init__(self, databases: list[OfficeDB]) -> None:
        self.databases = databases

    def running_databases(self) -> list[OfficeDB]:
        return self.databases


@pytest.fixture
def setup(tmp_path):
    """(loop, office database, backup folder, data directory) with one running account."""
    data = tmp_path / "live"
    store = ControlStore(data)
    account = store.create_account("Main", "alpaca", None, str(data / "accounts" / "one" / "office.db"))
    folder = tmp_path / "copies"
    with OfficeDB(account.db_path) as db:
        yield BackupLoop(data, folder, FakeSupervisor([db])), db, folder, data


def test_copies_at_once_and_then_every_six_hours_even_after_a_restart(setup):
    loop, db, folder, data = setup
    assert loop.run_once(NOW) == timedelta(hours=6)
    restarted = BackupLoop(data, folder, FakeSupervisor([db]))
    assert restarted.run_once(NOW + timedelta(hours=1)) == timedelta(hours=5)
    assert len(list_sets(folder)) == 1
    restarted.run_once(NOW + timedelta(hours=6))
    assert len(list_sets(folder)) == 2


def test_the_cockpit_lists_the_copies_that_exist(setup):
    loop, db, folder, _ = setup
    loop.run_once(NOW - timedelta(days=900))
    by_hand = create_db_backup(db)["name"]
    loop.run_once(NOW)
    names = {record["name"] for record in db.list_backup_records()}
    assert names == {by_hand, list_sets(folder)[0][1].name}
    assert len(list_sets(folder)) == 1


def test_a_failed_copy_reaches_the_inbox_once_and_is_retried(setup, caplog):
    loop, db, folder, _ = setup
    folder.write_text("a file where the folder should be")

    assert loop.run_once(NOW) == RETRY_AFTER
    assert loop.run_once(NOW + RETRY_AFTER) == RETRY_AFTER

    messages = [m for m in db.list_inbox(unread_only=True) if m["kind"] == "backup_error"]
    assert len(messages) == 1
    assert "Automatic backup failed" in messages[0]["text"]
    assert "Automatic backup failed" in caplog.text

    folder.unlink()
    assert loop.run_once(NOW + 2 * RETRY_AFTER) == timedelta(hours=6)


def test_the_thread_starts_copies_and_stops(setup):
    loop, _, folder, _ = setup
    loop.start()
    try:
        assert loop.first_run_done.wait(timeout=10)
    finally:
        loop.stop()
    assert len(list_sets(folder)) == 1
    assert not loop.is_running()


def test_the_folder_defaults_to_the_data_directory(tmp_path, monkeypatch):
    monkeypatch.delenv("AI_FUND_BACKUP_DIR", raising=False)
    assert backup_dir(tmp_path) == tmp_path / "backups"
    monkeypatch.setenv("AI_FUND_BACKUP_DIR", str(tmp_path / "disk"))
    assert backup_dir(tmp_path) == tmp_path / "disk"
