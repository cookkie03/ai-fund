"""Per-ticker state, dossier sections, watchlist and flags."""

from __future__ import annotations

import json
from typing import Any

from storage.timestamps import utc_now_iso


class TickersMixin:
    """Per-ticker state, dossier sections, watchlist and flags."""

    def set_ticker_state(
        self, ticker: str, state: dict | str, updated_ts: str | None = None
    ) -> None:
        updated_ts = updated_ts or utc_now_iso()
        state_json = state if isinstance(state, str) else json.dumps(state)
        self._connection.execute(
            """
            INSERT INTO ticker_state (ticker, state_json, updated_ts)
            VALUES (?, ?, ?)
            ON CONFLICT(ticker) DO UPDATE SET
                state_json = excluded.state_json,
                updated_ts = excluded.updated_ts
            """,
            (ticker, state_json, updated_ts),
        )

    def get_ticker_state(self, ticker: str) -> dict | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM ticker_state WHERE ticker = ?", (ticker,)
            ).fetchone()
            if not row:
                return None
            return dict(row)

    def write_dossier_section(
        self, ticker: str, section: str, value: Any, author: str, ts: str
    ) -> int:
        ticker = ticker.upper().strip()
        with self.transaction():
            row = self._connection.execute(
                "SELECT version, document_json FROM dossier_versions "
                "WHERE ticker = ? ORDER BY version DESC LIMIT 1",
                (ticker,),
            ).fetchone()
            document = json.loads(row["document_json"]) if row else {"ticker": ticker, "desks": []}
            if isinstance(value, dict):
                value = {
                    "author": author,
                    "ts": ts,
                    "reference_date": ts[:10],
                    "confidence": None,
                    "status": "active",
                    **value,
                }
            if section in ("notes", "lessons", "decisions"):
                document.setdefault(section, []).append(value)
            elif section == "desks":
                document["desks"] = [item for item in document["desks"] if item["agent"] != author]
                document["desks"].append(value)
            else:
                document[section] = value
            version = row["version"] + 1 if row else 1
            document.update(version=version, updated_ts=ts, updated_by=author)
            self._connection.execute(
                "INSERT INTO dossier_versions VALUES (?, ?, ?, ?, ?, ?)",
                (ticker, version, ts, author, json.dumps([section]), json.dumps(document)),
            )
            if self.event_log is not None:
                self.event_log.append(
                    "dossier.updated",
                    ticker,
                    {
                        "ticker": ticker,
                        "version": version,
                        "sections": [section],
                    },
                    author,
                )
            return version

    def add_watchlist(
        self, ticker: str, note: str = "", added_ts: str | None = None, added_by: str = "unknown"
    ) -> None:
        added_ts = added_ts or utc_now_iso()
        self._connection.execute(
            """
            INSERT INTO watchlist (ticker, added_ts, note, added_by)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(ticker) DO UPDATE SET
                note = excluded.note,
                added_by = excluded.added_by,
                added_ts = excluded.added_ts
            """,
            (ticker, added_ts, note, added_by),
        )

    def remove_watchlist(self, ticker: str) -> bool:
        cursor = self._connection.execute("DELETE FROM watchlist WHERE ticker = ?", (ticker,))
        return cursor.rowcount > 0

    def list_watchlist(self) -> list[dict]:
        rows = self._connection.execute("SELECT * FROM watchlist ORDER BY ticker").fetchall()
        return [dict(r) for r in rows]

    def watchlist_count(self) -> int:
        row = self._connection.execute("SELECT COUNT(*) FROM watchlist").fetchone()
        return int(row[0]) if row else 0

    # Briefing state (key/value) can be used for flags
    def set_flag(self, key: str, value: str = "1", ts: str | None = None) -> None:
        ts = ts or utc_now_iso()
        self._connection.execute(
            """
            INSERT INTO briefing_state (key, value, updated_ts)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts
            """,
            (key, value, ts),
        )

    def get_flag(self, key: str) -> str | None:
        row = self._connection.execute(
            "SELECT value FROM briefing_state WHERE key = ?", (key,)
        ).fetchone()
        return str(row["value"]) if row else None
