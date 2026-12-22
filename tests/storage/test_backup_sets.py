"""Automatic backup sets: content, checks, thinning over time and restore."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from storage import backup_sets
from storage.backup_sets import back_up_and_thin, copies_to_delete, create_set, list_sets
from storage.control import ControlStore
from storage.control_secrets import SECRET_KIND_BROKER
from storage.office_db import OfficeDB

NOW = datetime(2026, 12, 22, 12, 0, tzinfo=UTC)


@pytest.fixture
def data_dir(tmp_path) -> Path:
    """Two accounts: one with a database and a saved key, one never started."""
    directory = tmp_path / "live"
    store = ControlStore(directory)
    first = store.create_account("Main", "alpaca", None, str(directory / "accounts" / "one" / "office.db"))
    store.create_account("Never started", "alpaca", None, str(directory / "accounts" / "two" / "office.db"))
    store.set_secret(first.id, SECRET_KIND_BROKER, "api_key", "KEY-123")
    with OfficeDB(first.db_path) as db:
        db.add_watchlist("AAPL")
    return directory


def _main_db(data_dir: Path) -> Path:
    return data_dir / "accounts" / "one" / "office.db"


def test_a_set_restores_accounts_keys_and_databases_together(data_dir, tmp_path):
    folder = tmp_path / "copies"
    with OfficeDB(_main_db(data_dir)) as running:  # the engine keeps writing while the copy is taken
        copy = create_set(data_dir, folder, NOW)
        running.add_watchlist("LATER")

    # The steps of docs/storage-verification.md: every file goes back to the path in manifest.json.
    shutil.rmtree(data_dir)
    for name, original in json.loads((copy / "manifest.json").read_text()).items():
        Path(original).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(copy / name, original)

    store = ControlStore(data_dir)
    account = next(a for a in store.list_accounts() if a.name == "Main")
    assert store.get_secret(account.id, SECRET_KIND_BROKER, "api_key") == "KEY-123"
    with OfficeDB(account.db_path) as db:
        assert [w["ticker"] for w in db.list_watchlist()] == ["AAPL"]


def test_only_the_owner_can_read_a_set(data_dir, tmp_path):
    copy = create_set(data_dir, tmp_path / "copies", NOW)
    assert (tmp_path / "copies").stat().st_mode & 0o777 == 0o700
    assert copy.stat().st_mode & 0o777 == 0o700
    assert {f.stat().st_mode & 0o777 for f in copy.iterdir()} == {0o600}


def test_a_year_of_copies_gets_thinner_with_age(tmp_path):
    """Simulate 500 days with a copy every 6 hours, thinning after each one."""
    copies: list[datetime] = []
    now = NOW
    for _ in range(500 * 4):
        now += timedelta(hours=6)
        copies.append(now)
        doomed = copies_to_delete(copies, now)
        copies = [c for c in copies if c not in doomed]

    ages = [now - c for c in copies]

    def count(newer: int, older: int) -> int:
        return sum(timedelta(days=newer) < age <= timedelta(days=older) for age in ages)

    assert ages[-1] == timedelta(0)
    assert sum(age < timedelta(days=2) for age in ages) == 8
    assert 11 <= count(2, 14) <= 13  # one a day
    assert 6 <= count(14, 60) <= 8  # one a week, plus a monthly one between two weekly ones
    assert 9 <= count(60, 365) <= 12  # one a month
    assert max(ages) <= timedelta(days=365)


def test_the_newest_copy_survives_even_when_everything_is_old():
    old = [NOW - timedelta(days=900), NOW - timedelta(days=800)]
    assert copies_to_delete(old, NOW) == [old[0]]


def test_thinning_never_touches_what_it_did_not_create(data_dir, tmp_path):
    folder = tmp_path / "copies"
    old = create_set(data_dir, folder, NOW - timedelta(days=900))
    by_hand = [folder / "backup_20200101_000000_000000.db", folder / f"{old.name} my copy"]
    by_hand[0].write_text("mine")
    shutil.copytree(old, by_hand[1])

    new, deleted = back_up_and_thin(data_dir, folder, NOW)

    assert deleted == [old.name]
    assert new.is_dir() and not old.exists()
    assert all(path.exists() for path in by_hand)


def _damage_database(data_dir: Path) -> None:
    path = _main_db(data_dir)
    with sqlite3.connect(path) as connection:
        connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    connection.close()
    content = bytearray(path.read_bytes())
    content[4096 * 3 : 4096 * 30] = os.urandom(4096 * 27)
    path.write_bytes(content)


def _change_key(data_dir: Path) -> None:
    from cryptography.fernet import Fernet

    (data_dir / "master.key").write_bytes(Fernet.generate_key())


def _lose_database(data_dir: Path) -> None:
    _main_db(data_dir).unlink()


def _fill_disk(data_dir: Path, monkeypatch) -> None:
    usage = shutil.disk_usage(data_dir)
    monkeypatch.setattr(backup_sets.shutil, "disk_usage", lambda path: usage._replace(free=10))


@pytest.mark.parametrize("problem", [_damage_database, _change_key, _lose_database, _fill_disk])
def test_a_bad_copy_is_refused_and_the_old_ones_stay(data_dir, tmp_path, monkeypatch, problem):
    folder = tmp_path / "copies"
    good = create_set(data_dir, folder, NOW - timedelta(days=900))
    if problem is _fill_disk:
        problem(data_dir, monkeypatch)
    else:
        problem(data_dir)

    with pytest.raises((backup_sets.BackupError, sqlite3.DatabaseError)):
        back_up_and_thin(data_dir, folder, NOW)

    assert [path for _, path in list_sets(folder)] == [good]


def test_leftovers_of_a_killed_copy_are_not_a_set_and_get_removed(data_dir, tmp_path):
    folder = tmp_path / "copies"
    leftover = folder / "auto_20261220T000000Z.partial"
    leftover.mkdir(parents=True)
    assert list_sets(folder) == []
    back_up_and_thin(data_dir, folder, NOW)
    assert not leftover.exists()
