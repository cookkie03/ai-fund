"""Map of one analysis: which agents spoke to each other, what each of them used, and how it ended."""

from __future__ import annotations

from typing import Any

# These tools send a message or a proposal: the map draws them as arrows, not as data an agent used.
_ARROW_TOOLS = ("send_message", "submit_proposal", "decide_proposal")


class AnalysisMapReads:
    """The map of one analysis cycle, built only from stored rows."""

    def analysis_map(self, cycle_id: int) -> dict[str, Any] | None:
        """Links between agents, tools used, proposal and order of a cycle; None when it does not exist.

        Example of a link: ``{"from": "ticker:NVDA", "to": "risk_analyst", "messages": 1}``.
        """
        return self._with_conn(lambda conn: _analysis_map(conn, cycle_id))


def _analysis_map(conn: Any, cycle_id: int) -> dict[str, Any] | None:
    cycle = conn.execute(
        "SELECT id, ticker, status, opened_ts, closed_ts, outcome FROM cycles WHERE id = ?", (cycle_id,)
    ).fetchone()
    if cycle is None:
        return None
    # A message is stored in the chat of the agent that reads it. An agent also keeps its own replies in
    # its own chat, and the system writes there too: neither is one agent speaking to another.
    links = conn.execute(
        """SELECT m.author AS "from", c.agent AS "to", COUNT(*) AS messages
           FROM messages m JOIN chats c ON c.id = m.chat_id
           WHERE m.cycle_id = ? AND m.kind = 'original' AND m.author != c.agent AND m.author != 'system'
           GROUP BY m.author, c.agent ORDER BY MIN(m.id)""",
        (cycle_id,),
    ).fetchall()
    marks = ", ".join("?" for _ in _ARROW_TOOLS)
    tools = conn.execute(
        f"""SELECT agent, tool, COUNT(*) AS calls, SUM(error IS NOT NULL) AS errors
            FROM tool_calls WHERE cycle_id = ? AND tool NOT IN ({marks})
            GROUP BY agent, tool ORDER BY MIN(id)""",
        (cycle_id, *_ARROW_TOOLS),
    ).fetchall()
    proposal = conn.execute(
        """SELECT id, agent, status, direction, conviction, reason, decided_by, decision_reason
           FROM proposals WHERE cycle_id = ? ORDER BY id DESC LIMIT 1""",
        (cycle_id,),
    ).fetchone()
    order = conn.execute(
        """SELECT o.id, o.side, o.status, o.approval_status FROM orders o
           JOIN proposals p ON p.id = o.proposal_id WHERE p.cycle_id = ? ORDER BY o.id DESC LIMIT 1""",
        (cycle_id,),
    ).fetchone()
    # Why the system ended the analysis without a trade (workflows/cycle.py writes this message).
    stopped = conn.execute(
        """SELECT text FROM messages WHERE cycle_id = ? AND author = 'system' AND text LIKE 'Auto-deferred:%'
           ORDER BY id DESC LIMIT 1""",
        (cycle_id,),
    ).fetchone()
    return {
        **dict(cycle),
        "links": [dict(row) for row in links],
        "tools": [dict(row) for row in tools],
        "proposal": dict(proposal) if proposal else None,
        "order": dict(order) if order else None,
        "stopped_because": stopped["text"] if stopped else None,
    }
