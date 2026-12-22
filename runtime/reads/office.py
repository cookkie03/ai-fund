"""Agents, their usage and tool calls, cycles, chats, scheduled tasks and the inbox."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from runtime.reads.dtos import (
    CycleDTO,
    InboxItemDTO,
    MessageDTO,
    ScheduledTaskDTO,
)

if TYPE_CHECKING:
    pass


class OfficeReads:
    """Agents, their usage and tool calls, cycles, chats, scheduled tasks and the inbox."""

    def agents(self) -> list[dict[str, Any]]:
        from datetime import datetime

        conn = self._get_connection()
        try:
            rows = conn.execute(
                "SELECT agent, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, "
                "SUM(cost) AS cost FROM llm_calls WHERE date(ts) = ? GROUP BY agent",
                (datetime.now(UTC).date().isoformat(),),
            ).fetchall()
            usage = {row['agent']: row for row in rows}
            states = {row['name']: row for row in conn.execute('SELECT * FROM agents')}
            result = []
            configs = self._runtime.office.settings.agents
            agent_configs = [(name, config) for name, config in configs.items() if name != "ticker_agent"]
            agent_configs.extend((name, configs["ticker_agent"]) for name in states
                                 if name.startswith("ticker:") and "ticker_agent" in configs)
            for name, config in agent_configs:
                row = usage.get(name)
                tokens_in = int(row['tokens_in']) if row else 0
                tokens_out = int(row['tokens_out']) if row else 0
                state = states.get(name)
                result.append({
                    'name': name, 'role': name, 'model': config.model,
                    'kind': 'ticker' if name.startswith('ticker:') else 'core',
                    'ticker': name.removeprefix('ticker:') if name.startswith('ticker:') else None,
                    'supervisor': 'portfolio_manager' if name.startswith('ticker:') else None,
                    'status': state['status'] if state else 'idle',
                    'current_task': json.loads(state['current_task_json']) if state and state['current_task_json'] else None,
                    'last_activity_ts': state['last_activity_ts'] if state else None,
                    'today_tokens_in': tokens_in, 'today_tokens_out': tokens_out,
                    'today_tokens': tokens_in + tokens_out,
                    'today_cost': float(row['cost']) if row else 0.0,
                })
            return result
        finally:
            if self.db_path != ':memory:':
                conn.close()

    def tool_calls(
        self, agent: str | None = None, cycle: int | None = None,
        after: int | None = None, limit: int = 100,
    ) -> list[dict[str, Any]]:
        """Tool calls, oldest first: the latest ``limit`` ones, or the next ones after the id ``after``."""
        conn = self._get_connection()
        try:
            query = ("SELECT t.*, c.topic FROM tool_calls t LEFT JOIN chats c ON c.id = t.chat_id "
                     "WHERE t.id > ?")
            params: list[Any] = [after or 0]
            if agent is not None:
                query += " AND t.agent = ?"
                params.append(agent)
            if cycle is not None:
                query += " AND t.cycle_id = ?"
                params.append(cycle)
            query += f" ORDER BY t.id {'DESC' if after is None else 'ASC'} LIMIT ?"
            params.append(limit)
            rows = conn.execute(query, params).fetchall()
            if after is None:
                rows.reverse()
            result = []
            for row in rows:
                item = dict(row)
                item['params'] = json.loads(item.pop('params_json'))
                item['result'] = json.loads(item.pop('result_json'))
                item['success'] = item['error'] is None
                item['compacted'] = bool(item['compacted'])
                result.append(item)
            return result
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def usage(
        self, agent: str | None = None, from_ts: datetime | None = None,
        to_ts: datetime | None = None,
    ) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            query = "SELECT agent, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, SUM(cost) AS cost, COUNT(*) AS calls FROM llm_calls WHERE 1=1"
            params: list[Any] = []
            if agent is not None:
                query += " AND agent = ?"
                params.append(agent)
            if from_ts is not None:
                query += " AND julianday(ts) >= julianday(?)"
                params.append(from_ts.isoformat())
            if to_ts is not None:
                query += " AND julianday(ts) < julianday(?)"
                params.append(to_ts.isoformat())
            query += " GROUP BY agent ORDER BY agent"
            return [dict(row) for row in conn.execute(query, params)]
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def chat_topics(self, agent: str) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            rows = conn.execute(
                "SELECT c.id, c.topic, c.created_at, "
                "(SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS message_count, "
                "m.id AS message_id, m.text, m.author, m.ts, m.cycle_id, cy.ticker "
                "FROM chats c LEFT JOIN messages m ON m.id = "
                "(SELECT id FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1) "
                "LEFT JOIN cycles cy ON cy.id = m.cycle_id WHERE c.agent = ? "
                "ORDER BY COALESCE(m.ts, c.created_at) DESC, c.id DESC", (agent,),
            ).fetchall()
            return [{
                'id': r['id'], 'topic': r['topic'], 'title': r['topic'],
                'ticker': r['ticker'], 'cycle_id': r['cycle_id'],
                'message_count': r['message_count'],
                'last_activity_ts': r['ts'] or r['created_at'],
                'last_message': {'id': r['message_id'], 'text': r['text'],
                                 'author': r['author'], 'ts': r['ts']} if r['message_id'] else None,
            } for r in rows]
        finally:
            if self.db_path != ':memory:':
                conn.close()

    def cycles(
        self,
        ticker: str | None = None,
        status: str | None = None,
        limit: int = 50,
    ) -> list[CycleDTO]:
        conn = self._get_connection()
        try:
            query = "SELECT * FROM cycles WHERE 1=1"
            params: list[Any] = []
            if ticker:
                query += " AND ticker = ?"
                params.append(ticker.upper().strip())
            if status:
                query += " AND status = ?"
                params.append(status)
            query += " ORDER BY id DESC LIMIT ?"
            params.append(limit)

            rows = conn.execute(query, params).fetchall()
            return [
                CycleDTO(
                    id=int(r["id"]),
                    ticker=str(r["ticker"]),
                    status=str(r["status"]),
                    opened_ts=str(r["opened_ts"]),
                    closed_ts=r["closed_ts"],
                    outcome=r["outcome"],
                    budget_used=json.loads(r["budget_used_json"]) if r["budget_used_json"] else {},
                )
                for r in rows
            ]
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def cycle(self, cycle_id: int) -> CycleDTO | None:
        conn = self._get_connection()
        try:
            row = conn.execute("SELECT * FROM cycles WHERE id = ?", (cycle_id,)).fetchone()
            if not row:
                return None
            msg_rows = conn.execute(
                "SELECT * FROM messages WHERE cycle_id = ? ORDER BY id ASC", (cycle_id,)
            ).fetchall()
            messages = [
                MessageDTO(
                    id=int(m["id"]),
                    chat_id=int(m["chat_id"]),
                    author=str(m["author"]),
                    ts=str(m["ts"]),
                    text=str(m["text"]),
                    kind=str(m["kind"]),
                    cycle_id=cycle_id,
                )
                for m in msg_rows
            ]
            return CycleDTO(
                id=int(row["id"]),
                ticker=str(row["ticker"]),
                status=str(row["status"]),
                opened_ts=str(row["opened_ts"]),
                closed_ts=row["closed_ts"],
                outcome=row["outcome"],
                budget_used=json.loads(row["budget_used_json"]) if row["budget_used_json"] else {},
                messages=messages,
            )
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def chat(self, agent: str, topic: str, limit: int = 50) -> list[MessageDTO]:
        conn = self._get_connection()
        try:
            chat_row = conn.execute(
                "SELECT id FROM chats WHERE agent = ? AND topic = ?", (agent, topic)
            ).fetchone()
            if not chat_row:
                return []
            chat_id = int(chat_row["id"])
            rows = conn.execute(
                # Latest `limit` messages, returned oldest-first for display.
                "SELECT * FROM (SELECT * FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?) "
                "ORDER BY id ASC",
                (chat_id, limit),
            ).fetchall()
            return [
                MessageDTO(
                    id=int(r["id"]),
                    chat_id=chat_id,
                    author=str(r["author"]),
                    ts=str(r["ts"]),
                    text=str(r["text"]),
                    kind=str(r["kind"]),
                    cycle_id=r["cycle_id"],
                )
                for r in rows
            ]
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def scheduled_tasks(
        self,
        status: str | None = None,
        limit: int = 50,
    ) -> list[ScheduledTaskDTO]:
        conn = self._get_connection()
        try:
            query = "SELECT * FROM scheduled_tasks WHERE 1=1"
            params: list[Any] = []
            if status:
                query += " AND status = ?"
                params.append(status)
            query += " ORDER BY id DESC LIMIT ?"
            params.append(limit)

            rows = conn.execute(query, params).fetchall()
            return [
                ScheduledTaskDTO(
                    id=int(r["id"]),
                    agent=str(r["agent"]),
                    chat=str(r["chat"]),
                    when_ts=str(r["when_ts"]),
                    source=str(r["source"]),
                    reason=str(r["reason"]),
                    data=json.loads(r["data_json"]) if r["data_json"] else {},
                    status=str(r["status"]),
                    attempts=int(r["attempts"]),
                    next_attempt_ts=r["next_attempt_ts"],
                    merged_into=r["merged_into"],
                )
                for r in rows
            ]
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def inbox(self, unread_only: bool = False, limit: int = 50) -> list[InboxItemDTO]:
        conn = self._get_connection()
        try:
            query = "SELECT * FROM inbox WHERE 1=1"
            params: list[Any] = []
            if unread_only:
                query += " AND read = 0"
            query += " ORDER BY id DESC LIMIT ?"
            params.append(limit)

            rows = conn.execute(query, params).fetchall()
            return [
                InboxItemDTO(
                    id=int(r["id"]),
                    ts=str(r["ts"]),
                    kind=str(r["kind"]),
                    text=str(r["text"]),
                    read=bool(r["read"]),
                )
                for r in rows
            ]
        finally:
            if self.db_path != ":memory:":
                conn.close()
