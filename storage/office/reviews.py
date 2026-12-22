"""Trade reviews, the closed trades that still need one, and what was known before an entry."""

from __future__ import annotations

import json
from typing import Any

from storage.timestamps import utc_now_iso


class ReviewsMixin:
    """Trade reviews, the closed trades that still need one, and what was known before an entry."""

    def insert_trade_review(
        self,
        trade_id: int,
        author: str,
        decision_quality: str,
        reasoning: str,
        lesson: str | None,
        evidence: dict[str, Any],
        ts: str | None = None,
    ) -> int:
        """Add a review and return its version. Rows never change: a correction is the next version."""
        with self.transaction():
            version = self._connection.execute(
                "SELECT COALESCE(MAX(version), 0) + 1 FROM trade_reviews WHERE trade_id = ? AND author = ?",
                (trade_id, author),
            ).fetchone()[0]
            self._connection.execute(
                "INSERT INTO trade_reviews (trade_id, author, version, ts, decision_quality, reasoning, lesson, "
                "evidence_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (trade_id, author, version, ts or utc_now_iso(), decision_quality, reasoning, lesson, json.dumps(evidence)),
            )
        return int(version)

    def has_agent_review(self, trade_id: int) -> bool:
        """True once the ticker agent has reviewed the trade."""
        return self._connection.execute(
            "SELECT 1 FROM trade_reviews WHERE trade_id = ? AND author LIKE 'ticker:%'", (trade_id,)
        ).fetchone() is not None

    def trades_to_review(self) -> list[dict]:
        """Closed trades without the agent's review, except those closed before reviews existed."""
        rows = self._connection.execute(
            """
            SELECT * FROM trades t
            WHERE closed_ts IS NOT NULL
              AND julianday(closed_ts) >= (SELECT julianday(applied_at) FROM schema_version WHERE version = 18)
              AND NOT EXISTS (SELECT 1 FROM trade_reviews r WHERE r.trade_id = t.id AND r.author LIKE 'ticker:%')
            ORDER BY closed_ts
            """
        ).fetchall()
        return [dict(row) for row in rows]

    def queue_trade_review(self, trade_id: int, ticker: str, now_ts: str) -> int | None:
        """Queue the review of a closed trade; None when it is already waiting or done."""
        chat = f"review:{trade_id}"
        with self.transaction():
            waiting = self._connection.execute(
                "SELECT 1 FROM scheduled_tasks WHERE chat = ? AND status = 'pending'", (chat,)
            ).fetchone()
            if waiting or self.has_agent_review(trade_id):
                return None
            return self.enqueue_scheduled_task(
                agent=f"ticker:{ticker}",
                chat=chat,
                when_ts=now_ts,
                source="trade_review",
                reason=f"Review of closed trade #{trade_id} on {ticker}",
                data={"trade_id": trade_id, "ticker": ticker},
            )

    # --- What was known before an entry (julianday compares timestamps written in different formats) ---

    def dossier_before(self, ticker: str, ts: str) -> dict | None:
        """The ticker's dossier as it was at `ts`."""
        row = self._connection.execute(
            "SELECT document_json FROM dossier_versions WHERE ticker = ? AND julianday(ts) <= julianday(?) "
            "ORDER BY version DESC LIMIT 1",
            (ticker, ts),
        ).fetchone()
        return json.loads(row["document_json"]) if row else None

    def cycle_messages_before(self, cycle_id: int, ts: str, limit: int = 40) -> list[dict]:
        """The last messages of a cycle written by `ts`, oldest first."""
        rows = self._connection.execute(
            "SELECT id, author, ts, text FROM messages WHERE cycle_id = ? AND kind = 'original' "
            "AND julianday(ts) <= julianday(?) ORDER BY id DESC LIMIT ?",
            (cycle_id, ts, limit),
        ).fetchall()
        return [dict(row) for row in reversed(rows)]

    def news_before(self, ticker: str, ts: str, limit: int = 10) -> list[dict]:
        """The latest news on a ticker already collected at `ts`; publication alone is not enough."""
        rows = self._connection.execute(
            "SELECT id, headline, published_at FROM news WHERE EXISTS "
            "(SELECT 1 FROM json_each(news.tickers_json) WHERE value = ?) "
            "AND julianday(fetched_at) <= julianday(?) AND julianday(published_at) <= julianday(?) "
            "ORDER BY julianday(published_at) DESC LIMIT ?",
            (ticker, ts, ts, limit),
        ).fetchall()
        return [dict(row) for row in rows]
