"""Integrity of the office database: upgrades, constraints, transactions, restart, backup and restore."""

from __future__ import annotations

import os
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

import storage.office_db as office_db_module
from storage.backup import create_db_backup
from storage.migrations import MIGRATIONS
from storage.office_db import OfficeDB

NOW = "2026-06-01T10:00:00Z"


def _tables(db: OfficeDB) -> dict[str, list[tuple]]:
    """Columns of every table: (name, type, not null, primary key)."""
    names = [r["name"] for r in db.connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
    return {
        name: sorted((c["name"], c["type"], c["notnull"], c["pk"]) for c in db.connection.execute(f"PRAGMA table_info({name})"))
        for name in names
    }


def _assert_healthy(db: OfficeDB) -> None:
    assert db.connection.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert db.connection.execute("PRAGMA foreign_key_check").fetchall() == []


def _add_filled_trade(db: OfficeDB) -> int:
    """An order with one event and its trade, written with the columns that exist since version 1."""
    order_id = db.connection.execute(
        "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, created_ts) "
        "VALUES ('AAPL', 'buy', '{}', 'h', 'auto', 'cid-1', 'filled', ?)",
        (NOW,),
    ).lastrowid
    db.connection.execute(
        "INSERT INTO order_events (order_id, ts, event, detail_json) VALUES (?, ?, 'fill', '{}')", (order_id, NOW)
    )
    db.connection.execute(
        "INSERT INTO trades (ticker, entry_order_id, opened_ts, entry_price, qty) VALUES ('AAPL', ?, ?, 150.0, 10.0)",
        (order_id, NOW),
    )
    return order_id


@pytest.mark.parametrize("old_version", [version for version, _, _ in MIGRATIONS[:-1]])
def test_upgrade_from_every_old_version_keeps_data_and_matches_a_new_database(tmp_path, monkeypatch, old_version):
    path = tmp_path / "old.db"
    monkeypatch.setattr(office_db_module, "MIGRATIONS", MIGRATIONS[:old_version])
    with OfficeDB(path) as old:
        assert old.schema_version == old_version
        order_id = _add_filled_trade(old)
    monkeypatch.setattr(office_db_module, "MIGRATIONS", MIGRATIONS)

    with OfficeDB(path) as upgraded, OfficeDB(tmp_path / "new.db") as new:
        assert upgraded.schema_version == MIGRATIONS[-1][0]
        assert _tables(upgraded) == _tables(new)
        trade = upgraded.connection.execute("SELECT ticker, entry_order_id, entry_price, qty FROM trades").fetchone()
        assert tuple(trade) == ("AAPL", order_id, 150.0, 10.0)
        assert len(upgraded.list_order_events(order_id)) == 1
        _assert_healthy(upgraded)


def test_upgrade_removes_duplicate_news_and_renames_the_old_outcome(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    monkeypatch.setattr(office_db_module, "MIGRATIONS", MIGRATIONS[:12])
    with OfficeDB(path) as old:
        for title in ("first", "again"):
            old.connection.execute(
                "INSERT INTO news (url, headline, source, published_at, fetched_at) VALUES ('https://x.test/1', ?, 't', ?, ?)",
                (title, NOW, NOW),
            )
        cycle_id = old.open_cycle("AAPL", opened_ts=NOW)
        old.connection.execute("UPDATE cycles SET status = 'closed', outcome = 'rimando' WHERE id = ?", (cycle_id,))
    monkeypatch.setattr(office_db_module, "MIGRATIONS", MIGRATIONS)

    with OfficeDB(path) as upgraded:
        assert [r["headline"] for r in upgraded.connection.execute("SELECT headline FROM news")] == ["first"]
        assert upgraded.connection.execute("SELECT outcome FROM cycles").fetchone()["outcome"] == "auto_deferred"


def test_upgrade_separates_the_pm_reason_only_where_the_pm_really_gave_one(tmp_path, monkeypatch):
    """Before version 17 a decision overwrote `reason`; a proposal closed by the system kept the agent's."""
    path = tmp_path / "old.db"
    monkeypatch.setattr(office_db_module, "MIGRATIONS", MIGRATIONS[:16])
    with OfficeDB(path) as old:
        for reason in ("PM: too risky", "Agent: trend"):
            old.connection.execute(
                "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, decided_ts, "
                "decided_by, reason) VALUES ('AAPL', 'ticker:AAPL', 'deferred', 'buy', 0.5, ?, ?, 'portfolio_manager', ?)",
                (NOW, NOW, reason),
            )
        old.connection.execute(
            "INSERT INTO events (ts, type, actor, subject, payload) "
            "VALUES (?, 'proposal.decided', 'portfolio_manager', 'proposal:1', '{}')", (NOW,)
        )
        _add_filled_trade(old)
    monkeypatch.setattr(office_db_module, "MIGRATIONS", MIGRATIONS)

    with OfficeDB(path) as upgraded:
        rows = upgraded.connection.execute("SELECT reason, decision_reason FROM proposals ORDER BY id")
        assert [tuple(row) for row in rows] == [("PM: too risky", "PM: too risky"), ("Agent: trend", None)]
        assert upgraded.connection.execute("SELECT proposal_id FROM orders").fetchone()["proposal_id"] is None


def test_failed_migration_leaves_the_previous_version_untouched(tmp_path, monkeypatch):
    path = tmp_path / "office.db"
    OfficeDB(path).close()
    next_version = MIGRATIONS[-1][0] + 1
    broken = (next_version, "broken", "CREATE TABLE half_done (id INTEGER); INSERT INTO missing_table VALUES (1);")
    monkeypatch.setattr(office_db_module, "MIGRATIONS", [*MIGRATIONS, broken])

    with pytest.raises(sqlite3.OperationalError):
        OfficeDB(path)

    monkeypatch.setattr(office_db_module, "MIGRATIONS", MIGRATIONS)
    with OfficeDB(path) as db:
        assert db.schema_version == MIGRATIONS[-1][0]
        assert "half_done" not in _tables(db)


def test_foreign_keys_reject_orphans_and_cascade_to_events(tmp_path):
    with OfficeDB(tmp_path / "office.db") as db:
        with pytest.raises(sqlite3.IntegrityError):
            db.insert_order_event(999, "fill")
        order_id = _add_filled_trade(db)
        with pytest.raises(sqlite3.IntegrityError):  # an order with a trade cannot disappear
            db.connection.execute("DELETE FROM orders WHERE id = ?", (order_id,))
        db.connection.execute("DELETE FROM trades")
        db.connection.execute("DELETE FROM orders WHERE id = ?", (order_id,))
        assert db.list_order_events(order_id) == []


def test_error_in_a_nested_transaction_rolls_everything_back_and_publishes_nothing(tmp_path):
    published = []
    with OfficeDB(tmp_path / "office.db") as db:
        with pytest.raises(RuntimeError), db.transaction():
            db.add_watchlist("AAPL")
            db.add_on_commit(lambda: published.append("AAPL"))
            with db.transaction():
                db.add_watchlist("MSFT")
                raise RuntimeError("stop halfway")
        assert db.list_watchlist() == []
        assert published == []

        with db.transaction():  # the connection is usable again
            db.add_watchlist("NVDA")
        assert [w["ticker"] for w in db.list_watchlist()] == ["NVDA"]


def test_process_killed_inside_a_transaction_loses_only_that_transaction(tmp_path):
    path = tmp_path / "office.db"
    script = (
        "import os, sys\n"
        "from storage.office_db import OfficeDB\n"
        "db = OfficeDB(sys.argv[1])\n"
        "db.add_watchlist('AAPL')\n"
        "with db.transaction():\n"
        "    db.add_watchlist('MSFT')\n"
        "    os._exit(9)\n"
    )
    root = Path(__file__).parents[2]
    result = subprocess.run(
        [sys.executable, "-c", script, str(path)], cwd=root, env={**os.environ, "PYTHONPATH": str(root)}, timeout=30
    )
    assert result.returncode == 9

    with OfficeDB(path) as db:
        assert [w["ticker"] for w in db.list_watchlist()] == ["AAPL"]
        _assert_healthy(db)


def test_backup_taken_while_in_use_restores_on_an_isolated_copy(tmp_path):
    with OfficeDB(tmp_path / "live" / "office.db") as live:
        order_id = _add_filled_trade(live)
        backup = create_db_backup(live)
        live.add_watchlist("LATER")  # written after the backup
        backup_file = live.path.parent / "backups" / backup["name"]

        restored_path = tmp_path / "restored" / "office.db"
        restored_path.parent.mkdir()
        shutil.copy(backup_file, restored_path)
        with OfficeDB(restored_path) as restored:
            assert restored.get_order(order_id) == live.get_order(order_id)
            assert restored.list_watchlist() == []
            assert restored.schema_version == live.schema_version
            _assert_healthy(restored)
            restored.add_watchlist("COPY")
        assert [w["ticker"] for w in live.list_watchlist()] == ["LATER"]


def test_backups_made_by_hand_are_private_and_never_deleted(tmp_path):
    with OfficeDB(tmp_path / "office.db") as db:
        names = [create_db_backup(db)["name"] for _ in range(12)]
        assert len(set(names)) == 12
        files = sorted(p.name for p in (tmp_path / "backups").iterdir())
        assert files == sorted(names)
        assert sorted(r["name"] for r in db.list_backup_records()) == files
        assert {p.stat().st_mode & 0o777 for p in (tmp_path / "backups").iterdir()} == {0o600}
