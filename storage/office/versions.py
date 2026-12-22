"""Versioned risk limits, settings and prompts, plus backups, portfolio snapshots and the inbox."""

from __future__ import annotations

import json
from typing import Any

from storage.timestamps import utc_now_iso


class VersionsMixin:
    """Versioned risk limits, settings and prompts, plus backups, portfolio snapshots and the inbox."""

    def latest_risk_limits_version(self) -> dict | None:
        row = self._connection.execute(
            "SELECT * FROM risk_limits_versions ORDER BY version DESC LIMIT 1"
        ).fetchone()
        return dict(row) if row else None

    def insert_risk_limits_version(
        self, actor: str, reason: str, before: dict, after: dict, ts: str | None = None
    ) -> int:
        ts = ts or utc_now_iso()
        row = self._connection.execute(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM risk_limits_versions"
        ).fetchone()
        version = int(row[0])
        self._connection.execute(
            """
            INSERT INTO risk_limits_versions (version, ts, actor, reason, before_json, after_json)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (version, ts, actor, reason, json.dumps(before), json.dumps(after)),
        )
        return version

    def list_risk_limits_versions(self, limit: int = 50) -> list[dict]:
        rows = self._connection.execute(
            "SELECT * FROM risk_limits_versions ORDER BY version DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]

    def insert_settings_version(
        self, actor: str, reason: str, before: dict, after: dict, ts: str | None = None
    ) -> int:
        ts = ts or utc_now_iso()
        row = self._connection.execute(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM settings_versions"
        ).fetchone()
        version = int(row[0])
        self._connection.execute(
            """
            INSERT INTO settings_versions (version, ts, actor, reason, before_json, after_json)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (version, ts, actor, reason, json.dumps(before), json.dumps(after)),
        )
        return version

    def latest_settings_version(self) -> dict | None:
        row = self._connection.execute(
            "SELECT * FROM settings_versions ORDER BY version DESC LIMIT 1"
        ).fetchone()
        return dict(row) if row else None

    def list_settings_versions(self, limit: int = 50) -> list[dict]:
        rows = self._connection.execute(
            "SELECT * FROM settings_versions ORDER BY version DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]

    def insert_prompt_version(
        self, agent: str, actor: str, reason: str, text: str, ts: str | None = None
    ) -> tuple[int, int]:
        ts = ts or utc_now_iso()
        row = self._connection.execute(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM prompt_versions WHERE agent = ?", (agent,)
        ).fetchone()
        version = int(row[0])
        chars = len(text)
        self._connection.execute(
            """
            INSERT INTO prompt_versions (agent, version, ts, actor, reason, text, chars)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (agent, version, ts, actor, reason, text, chars),
        )
        return version, chars

    def latest_prompt_version(self, agent: str) -> dict | None:
        row = self._connection.execute(
            "SELECT * FROM prompt_versions WHERE agent = ? ORDER BY version DESC LIMIT 1", (agent,)
        ).fetchone()
        return dict(row) if row else None

    def list_prompt_versions(self, agent: str, limit: int = 50) -> list[dict]:
        rows = self._connection.execute(
            "SELECT * FROM prompt_versions WHERE agent = ? ORDER BY version DESC LIMIT ?", (agent, limit)
        ).fetchall()
        return [dict(r) for r in rows]

    def insert_backup_record(self, name: str, size_bytes: int, ts: str | None = None) -> None:
        ts = ts or utc_now_iso()
        self._connection.execute(
            "INSERT OR REPLACE INTO backup_records (name, ts, size_bytes) VALUES (?, ?, ?)",
            (name, ts, size_bytes),
        )

    def delete_backup_record(self, name: str) -> None:
        """Forget a backup whose file has been removed."""
        self._connection.execute("DELETE FROM backup_records WHERE name = ?", (name,))

    def list_backup_records(self, limit: int = 50) -> list[dict]:
        rows = self._connection.execute(
            "SELECT * FROM backup_records ORDER BY ts DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]

    def insert_portfolio_snapshot(
        self, equity: float, cash: float, positions: list | str = "[]", ts: str | None = None
    ) -> None:
        ts = ts or utc_now_iso()
        pos_json = positions if isinstance(positions, str) else json.dumps(positions)
        self._connection.execute(
            """
            INSERT OR REPLACE INTO portfolio_snapshots (ts, equity, cash, positions_json)
            VALUES (?, ?, ?, ?)
            """,
            (ts, equity, cash, pos_json),
        )

    def latest_portfolio_snapshot(self) -> dict | None:
        row = self._connection.execute(
            "SELECT * FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1"
        ).fetchone()
        return dict(row) if row else None

    def add_inbox(self, kind: str, text: str, ts: str | None = None) -> int:
        ts = ts or utc_now_iso()
        cursor = self._connection.execute(
            "INSERT INTO inbox (ts, kind, text, read) VALUES (?, ?, ?, 0)",
            (ts, kind, text),
        )
        return int(cursor.lastrowid)

    def has_inbox_error(self, title: str) -> bool:
        """True when an error whose text starts with ``title`` is already in the inbox, read or not."""
        row = self._connection.execute(
            "SELECT 1 FROM inbox WHERE kind = 'error' AND text LIKE ?", (f"{title}%",)
        ).fetchone()
        return row is not None

    def list_inbox(self, unread_only: bool = False, limit: int = 50) -> list[dict]:
        query = "SELECT * FROM inbox"
        params: list[Any] = []
        if unread_only:
            query += " WHERE read = 0"
        query += " ORDER BY ts DESC, id DESC LIMIT ?"
        params.append(limit)
        rows = self._connection.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def mark_inbox_read(self, item_id: int) -> None:
        self._connection.execute("UPDATE inbox SET read = 1 WHERE id = ?", (item_id,))
