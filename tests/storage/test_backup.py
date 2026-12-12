"""Backups land next to the database they copy, never in the working directory."""

from pathlib import Path

from storage.backup import create_db_backup
from storage.office_db import OfficeDB


def test_default_backup_dir_is_next_to_the_database(tmp_path: Path, monkeypatch) -> None:
    workdir = tmp_path / "app"
    workdir.mkdir()
    monkeypatch.chdir(workdir)
    db = OfficeDB(tmp_path / "volume" / "office.db")
    try:
        result = create_db_backup(db)
    finally:
        db.close()
    assert (tmp_path / "volume" / "backups").is_dir()
    assert any((tmp_path / "volume" / "backups").iterdir())
    assert not (workdir / "data").exists()
    assert result
