"""One closed trade with its facts, the reasons of its entry and every review of it."""

from __future__ import annotations

from typing import Any

from analysis.trade_results import trade_facts


class TradeReviewReads:
    """One closed trade with its facts, the reasons of its entry and every review of it."""

    def trade_reviews(self, trade_id: int) -> dict[str, Any] | None:
        """Facts, reasons and reviews of a closed trade; None when it is open or does not exist."""
        return self._with_conn(lambda conn: _trade_reviews(conn, trade_id))


def _trade_reviews(conn: Any, trade_id: int) -> dict[str, Any] | None:
    trade = conn.execute(
        """SELECT t.*, p.reason AS agent_reason, p.decision_reason,
                  julianday(t.closed_ts) >= (SELECT julianday(applied_at) FROM schema_version WHERE version = 18)
                      AS agent_review_expected
           FROM trades t JOIN orders o ON o.id = t.entry_order_id LEFT JOIN proposals p ON p.id = o.proposal_id
           WHERE t.id = ? AND t.closed_ts IS NOT NULL""",
        (trade_id,),
    ).fetchone()
    if trade is None:
        return None
    reviews = conn.execute(
        """SELECT author, version, ts, decision_quality, reasoning, lesson FROM trade_reviews
           WHERE trade_id = ? ORDER BY author NOT LIKE 'ticker:%', author, version DESC""",
        (trade_id,),
    ).fetchall()
    return {
        "trade_id": trade["id"],
        "ticker": trade["ticker"],
        "opened_ts": trade["opened_ts"],
        "closed_ts": trade["closed_ts"],
        **trade_facts(trade),
        "agent_reason": trade["agent_reason"],
        "portfolio_manager_reason": trade["decision_reason"],
        # Trades closed before reviews existed never get one from the agent (storage/office/reviews.py).
        "agent_review_expected": bool(trade["agent_review_expected"]),
        "reviews": [dict(row) for row in reviews],
    }
