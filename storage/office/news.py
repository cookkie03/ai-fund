"""News sources, news items, their usage and calendar events."""

from __future__ import annotations

import json
import logging
from typing import Any

from storage.timestamps import utc_now_iso

logger = logging.getLogger(__name__)


class NewsMixin:
    """News sources, news items, their usage and calendar events."""

    def query_news(
        self,
        ticker: str | None = None,
        theme: str | None = None,
        q: str | None = None,
        since: str | None = None,
        limit: int = 50,
    ) -> list[dict]:
        query = "SELECT * FROM news WHERE 1=1"
        params: list[Any] = []
        if ticker:
            query += " AND (tickers_json LIKE ? OR headline LIKE ?)"
            params.extend([f'%"{ticker.upper()}"%', f'%{ticker}%'])
        if since:
            query += " AND published_ts >= ?"
            params.append(since)
        if q:
            query += " AND (headline LIKE ? OR summary LIKE ?)"
            params.extend([f'%{q}%', f'%{q}%'])
        query += " ORDER BY published_ts DESC, id DESC LIMIT ?"
        params.append(limit)
        rows = self._connection.execute(query, params).fetchall()
        items = []
        for r in rows:
            themes = json.loads(r["themes_json"] or "[]")
            if theme and theme.lower() not in [th.lower() for th in themes]:
                continue
            item = dict(r)
            item["tickers"] = json.loads(item.pop("tickers_json") or "[]")
            item["themes"] = themes
            item["has_full_text"] = bool(item["has_full_text"])
            items.append(item)
        return items

    def query_calendar(
        self,
        kind: str,
        from_ts: str | None = None,
        to_ts: str | None = None,
        tickers: list[str] | None = None,
    ) -> list[dict]:
        query = "SELECT * FROM calendar_events WHERE kind = ?"
        params: list[Any] = [kind]
        if from_ts:
            query += " AND ts >= ?"
            params.append(from_ts)
        if to_ts:
            query += " AND ts <= ?"
            params.append(to_ts)
        if tickers:
            placeholders = ",".join(["?"] * len(tickers))
            query += f" AND ticker IN ({placeholders})"
            params.extend([t.upper() for t in tickers])
        query += " ORDER BY ts ASC, id ASC"
        rows = self._connection.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def add_news_source(self, provider: str, name: str, url: str | None = None, enabled: int = 1) -> int:
        cursor = self._connection.execute(
            "INSERT INTO news_sources (provider, name, url, enabled, status) VALUES (?, ?, ?, ?, 'ok')",
            (provider, name, url, enabled),
        )
        return int(cursor.lastrowid)

    def list_news_sources(self) -> list[dict[str, Any]]:
        rows = self._connection.execute(
            """
            SELECT s.*, 
                   (SELECT COUNT(*) FROM news n WHERE n.source_id = s.id AND julianday(n.published_ts) >= julianday('now', '-1 day')) AS items_24h
            FROM news_sources s
            ORDER BY s.id
            """
        ).fetchall()
        return [dict(r) for r in rows]

    def set_news_source_enabled(self, source_id: int, enabled: int) -> bool:
        cursor = self._connection.execute(
            "UPDATE news_sources SET enabled = ? WHERE id = ?", (enabled, source_id)
        )
        return cursor.rowcount > 0

    def remove_news_source(self, source_id: int) -> bool:
        cursor = self._connection.execute("DELETE FROM news_sources WHERE id = ?", (source_id,))
        return cursor.rowcount > 0

    def update_news_source_status(self, source_id: int, status: str, last_error: str | None = None, last_fetch_ts: str | None = None) -> None:
        self._connection.execute(
            "UPDATE news_sources SET status = ?, last_error = ?, last_fetch_ts = COALESCE(?, last_fetch_ts) WHERE id = ?",
            (status, last_error, last_fetch_ts, source_id),
        )

    def insert_news(
        self,
        headline: str,
        summary: str | None,
        full_text: str | None,
        url: str | None,
        source_id: int | None,
        source: str,
        provider: str,
        published_ts: str,
        tickers: list[str] | str = "[]",
        themes: list[str] | str = "[]",
        image_url: str | None = None,
        has_full_text: int = 0,
        fetched_ts: str | None = None,
    ) -> int:
        fetched_ts = fetched_ts or utc_now_iso()
        tickers_json = tickers if isinstance(tickers, str) else json.dumps(tickers)
        themes_json = themes if isinstance(themes, str) else json.dumps(themes)
        with self.transaction():
            if url:
                existing = self._connection.execute(
                    "SELECT id, tickers_json FROM news WHERE url = ?", (url,)
                ).fetchone()
                if existing:
                    merged_tickers = tickers_json
                    try:
                        old = json.loads(existing["tickers_json"] or "[]")
                        new = json.loads(tickers_json or "[]")
                        merged_tickers = json.dumps(sorted({str(t) for t in [*old, *new] if t}))
                    except (ValueError, TypeError) as err:
                        logger.warning("News tickers unreadable, keeping the existing ones: %s", err)
                    self._connection.execute(
                        "UPDATE news SET headline = ?, summary = COALESCE(?, summary), "
                        "full_text = COALESCE(?, full_text), has_full_text = MAX(?, has_full_text), "
                        "tickers_json = ?, fetched_at = ?, stale = 0 WHERE id = ?",
                        (headline, summary, full_text, has_full_text, merged_tickers, fetched_ts, existing["id"])
                    )
                    return int(existing["id"])
            cursor = self._connection.execute(
                """
                INSERT INTO news (headline, summary, full_text, url, source_id, source, provider, published_ts, fetched_ts, tickers_json, themes_json, image_url, has_full_text, published_at, fetched_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (headline, summary, full_text, url, source_id, source, provider, published_ts, fetched_ts, tickers_json, themes_json, image_url, has_full_text, published_ts, fetched_ts),
            )
            return int(cursor.lastrowid)

    def log_news_usage(
        self,
        news_id: int | None = None,
        agent: str | None = None,
        kind: str = "read",
        cycle_id: int | None = None,
        chat_id: int | None = None,
        tool_call_id: int | None = None,
        topic: str | None = None,
        note: str | None = None,
        ts: str | None = None,
        news_ids: list[int] | None = None,
    ) -> list[int]:
        ts = ts or utc_now_iso()
        ids = news_ids if news_ids is not None else ([news_id] if news_id is not None else [])
        usage_ids = []
        with self.transaction():
            for nid in ids:
                cursor = self._connection.execute(
                    """
                    INSERT INTO news_usage (news_id, agent, kind, ts, cycle_id, chat_id, tool_call_id, topic, note)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (nid, agent, kind, ts, cycle_id, chat_id, tool_call_id, topic, note),
                )
                usage_ids.append(int(cursor.lastrowid))
                if self.event_log:
                    self.event_log.append(
                        "news.used", f"news:{nid}",
                        {"news_id": nid, "agent": agent, "kind": kind, "ts": ts},
                        actor=agent or "system",
                    )
        return usage_ids

    def insert_calendar_event(
        self,
        kind: str,
        ts: str,
        title: str,
        country: str | None = None,
        ticker: str | None = None,
        importance: str | None = None,
        actual: float | None = None,
        forecast: float | None = None,
        previous: float | None = None,
        source: str = "openbb",
        fetched_at: str | None = None,
    ) -> int:
        fetched_at = fetched_at or utc_now_iso()
        cursor = self._connection.execute(
            """
            INSERT INTO calendar_events (kind, ts, title, country, ticker, importance, actual, forecast, previous, source, fetched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(kind, ts, title, ticker) DO UPDATE SET
                actual = COALESCE(excluded.actual, actual),
                forecast = COALESCE(excluded.forecast, forecast),
                previous = COALESCE(excluded.previous, previous),
                importance = COALESCE(excluded.importance, importance)
            """,
            (kind, ts, title, country, ticker, importance, actual, forecast, previous, source, fetched_at),
        )
        return int(cursor.lastrowid or 0)
