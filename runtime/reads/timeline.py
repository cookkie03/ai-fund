"""Operational timeline: what happened, what has a time in the future, and what fires only on a condition."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from config.defaults import MARKET_SHOCK_THRESHOLDS

# The events worth a line on the timeline; the rest (chat messages, tool calls, syncs) would only hide them.
_PAST_TYPES = (
    "task.delivered",
    "task.merged",
    "task.moved",
    "task.cancelled",
    "cycle.closed",
    "proposal.submitted",
    "proposal.decided",
    "order.created",
    "order.approved",
    "order.rejected",
    "order.status_changed",
    "trade.opened",
    "trade.reduced",
    "trade.closed",
    "trade.reviewed",
    "halt.changed",
    "runtime.started",
    "runtime.stopped",
)
_CALENDAR_DAYS = 14


class TimelineReads:
    """Operational timeline of the office, or of one ticker or one agent."""

    def timeline(self, ticker: str | None = None, agent: str | None = None, limit: int = 100) -> dict[str, Any]:
        """Three lists: ``past`` (newest first), ``planned`` (soonest first) and ``armed`` rules, which have no time."""
        ticker = ticker.upper().strip() if ticker else None
        limit = max(1, min(limit, 500))
        now = self._now()
        planned = self._with_conn(lambda conn: _planned_tasks(conn, ticker, agent, limit))
        if agent is None:
            planned += self._calendar_until(now, ticker)
            planned += self._orders_to_approve(ticker)
        return {
            "now": _iso(now),
            "past": self._with_conn(lambda conn: _past_events(conn, ticker, agent, limit)),
            "planned": sorted(planned, key=lambda item: item["ts"]),
            "armed": self._armed_rules(ticker) if agent is None else [],
        }

    def _calendar_until(self, now: Any, ticker: str | None) -> list[dict[str, Any]]:
        """Published macro and earnings dates of the next two weeks."""
        events = self.calendar_events(from_ts=_iso(now), to_ts=_iso(now + timedelta(days=_CALENDAR_DAYS)))
        return [
            {
                "id": f"calendar:{event['id']}",
                "ts": event["ts"],
                "type": event["kind"],
                "ticker": event["ticker"],
                "agent": None,
                "source": event["source"],
                "reason": event["title"],
                "attempts": 0,
            }
            for event in events
            if ticker is None or event["ticker"] == ticker
        ]

    def _orders_to_approve(self, ticker: str | None) -> list[dict[str, Any]]:
        """The orders that wait for an approval, at the time they expire: all together, when the job runs."""
        expiry = next((job.next_due for job in self._runtime.scheduler.jobs if job.name == "expire_pending"), None)
        if expiry is None:
            return []
        sql = "SELECT id, ticker, side FROM orders WHERE approval_status = 'pending' AND (? IS NULL OR ticker = ?)"
        rows = self._with_conn(lambda conn: conn.execute(sql, (ticker, ticker)).fetchall())
        return [
            {
                "id": f"order:{row['id']}",
                "ts": _iso(expiry),
                "type": "order_expiry",
                "ticker": row["ticker"],
                "agent": None,
                "source": None,
                "reason": f"Order #{row['id']} to {row['side']} {row['ticker']} expires without your approval",
                "attempts": 0,
            }
            for row in rows
        ]

    def _armed_rules(self, ticker: str | None) -> list[dict[str, Any]]:
        """The alert rules in force and the tickers they watch. Nobody can know when they will fire."""
        alerts = self._runtime.office.settings.alerts
        held, watched = self._with_conn(_watched_tickers)
        rules = [
            {"kind": "price", "tickers": sorted(held | watched), "settings": alerts.price.model_dump()},
            {"kind": "earnings", "tickers": sorted(held), "settings": alerts.earnings.model_dump()},
            {"kind": "calendar", "tickers": [], "settings": alerts.calendar.model_dump()},
            # Always on: its thresholds are not a setting, and it watches the whole market, not an instrument.
            {"kind": "market", "tickers": [], "settings": {
                "enabled": True,
                "thresholds": {fund: float(move) for fund, move in MARKET_SHOCK_THRESHOLDS.items()},
            }},
        ]
        return rules if ticker is None else [rule for rule in rules if ticker in rule["tickers"]]


def _iso(moment: Any) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def _past_events(conn: Any, ticker: str | None, agent: str | None, limit: int) -> list[dict[str, Any]]:
    """Stored events, with the ticker, source and reason taken from the task or order they are about."""
    marks = ", ".join("?" for _ in _PAST_TYPES)
    rows = conn.execute(
        f"""
        SELECT * FROM (
            SELECT e.id, e.ts, e.type, e.actor,
                   -- a trade review's chat is "review:<trade id>": its ticker is in the task's data
                   UPPER(COALESCE(json_extract(e.payload, '$.ticker'), o.ticker,
                                  json_extract(t.data_json, '$.ticker'), t.chat)) AS ticker,
                   COALESCE(t.agent, e.actor) AS agent,
                   t.source AS source,
                   COALESCE(t.reason, json_extract(e.payload, '$.reason'), p.reason) AS reason,
                   COALESCE(json_extract(e.payload, '$.outcome'), json_extract(e.payload, '$.exit_reason'),
                            json_extract(e.payload, '$.status'),
                            json_extract(e.payload, '$.decision_quality')) AS status,
                   json_extract(e.payload, '$.halted') AS halted,
                   o.id AS order_id, o.side AS side,
                   json_extract(e.payload, '$.cycle_id') AS cycle_id
            FROM events e
            LEFT JOIN orders o ON o.id = json_extract(e.payload, '$.order_id')
            LEFT JOIN scheduled_tasks t
                ON e.type LIKE 'task.%' AND t.id = CAST(json_extract(e.payload, '$.task_id') AS INTEGER)
            -- proposal events name their proposal; order events reach it through the order (#99)
            LEFT JOIN proposals p
                ON p.id = CASE WHEN e.type LIKE 'proposal.%' THEN json_extract(e.payload, '$.id') ELSE o.proposal_id END
            WHERE e.type IN ({marks})
        )
        WHERE (? IS NULL OR ticker = ?) AND (? IS NULL OR agent = ?)
        ORDER BY id DESC LIMIT ?
        """,
        (*_PAST_TYPES, ticker, ticker, agent, agent, limit),
    ).fetchall()
    return [dict(row) for row in rows]


def _planned_tasks(conn: Any, ticker: str | None, agent: str | None, limit: int) -> list[dict[str, Any]]:
    """Pending scheduled tasks, at the time of their next attempt."""
    rows = conn.execute(
        """
        SELECT * FROM (
            SELECT 'task:' || id AS id, COALESCE(next_attempt_ts, when_ts) AS ts, 'task' AS type,
                   UPPER(COALESCE(json_extract(data_json, '$.ticker'), chat)) AS ticker,
                   agent, source, reason, attempts
            FROM scheduled_tasks WHERE status = 'pending'
        )
        WHERE (? IS NULL OR ticker = ?) AND (? IS NULL OR agent = ?)
        ORDER BY ts LIMIT ?
        """,
        (ticker, ticker, agent, agent, limit),
    ).fetchall()
    return [dict(row) for row in rows]


def _watched_tickers(conn: Any) -> tuple[set[str], set[str]]:
    """Tickers with an open trade, and tickers on the watchlist."""
    held = conn.execute("SELECT DISTINCT UPPER(ticker) FROM trades WHERE closed_ts IS NULL")
    watched = conn.execute("SELECT UPPER(ticker) FROM watchlist")
    return {row[0] for row in held}, {row[0] for row in watched}
