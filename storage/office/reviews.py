"""Trade reviews, the closed trades that still need one, and what was known before an entry."""

from __future__ import annotations

import json
from datetime import date
from typing import Any

from storage.timestamps import utc_now_iso

# An opinion longer than this is cut in the text for the agents; the cockpit shows all of it.
MAX_OPINION_CHARS = 300


def luca_opinion(reviews: list[dict]) -> str | None:
    """Luca's latest review as the agents read it: signed, dated and quoted. None when there is none.

    The agents learn what Luca wrote only from here: to hide his reviews from them, return None.
    Example: ``Luca's opinion (2026-06-09), decision poor: "The size was too large"``.
    """
    review = next((review for review in reviews if review["author"] == "luca"), None)
    if review is None:
        return None
    text = review["lesson"] or review["reasoning"]
    if len(text) > MAX_OPINION_CHARS:
        text = text[:MAX_OPINION_CHARS] + "…"
    return f"Luca's opinion ({review['ts'][:10]}), decision {review['decision_quality']}: {json.dumps(text, ensure_ascii=False)}"


def select_closed_trades(
    conn: Any,
    trade_id: int | None = None,
    ticker: str | None = None,
    exit_reason: str | None = None,
    closed_from: date | None = None,
    closed_to: date | None = None,
) -> list[dict]:
    """Closed trades with the two reasons of their proposal, newest first; None means no filter."""
    rows = conn.execute(
        """
        SELECT t.*, p.reason AS agent_reason, p.decision_reason
        FROM trades t JOIN orders o ON o.id = t.entry_order_id LEFT JOIN proposals p ON p.id = o.proposal_id
        WHERE t.closed_ts IS NOT NULL
          AND (:trade_id IS NULL OR t.id = :trade_id)
          AND (:ticker IS NULL OR t.ticker = UPPER(TRIM(:ticker)))
          AND (:exit_reason IS NULL OR t.exit_reason = :exit_reason)
          AND (:closed_from IS NULL OR DATE(t.closed_ts) >= :closed_from)
          AND (:closed_to IS NULL OR DATE(t.closed_ts) <= :closed_to)
        ORDER BY julianday(t.closed_ts) DESC, t.id DESC
        """,
        {
            "trade_id": trade_id,
            "ticker": ticker,
            "exit_reason": exit_reason,
            "closed_from": closed_from.isoformat() if closed_from else None,
            "closed_to": closed_to.isoformat() if closed_to else None,
        },
    ).fetchall()
    return [dict(row) for row in rows]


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

    def latest_trade_reviews(self, trade_id: int) -> list[dict]:
        """The current review of each author on a trade, the ticker agent's first."""
        rows = self._connection.execute(
            "SELECT author, version, ts, decision_quality, reasoning, lesson FROM trade_reviews r "
            "WHERE trade_id = ? AND version = (SELECT MAX(version) FROM trade_reviews "
            "WHERE trade_id = r.trade_id AND author = r.author) ORDER BY author NOT LIKE 'ticker:%', author",
            (trade_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def closed_trades(self, **filters: Any) -> list[dict]:
        """Closed trades with the reasons of their proposal, newest first; for the filters see `select_closed_trades`."""
        return select_closed_trades(self._connection, **filters)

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
