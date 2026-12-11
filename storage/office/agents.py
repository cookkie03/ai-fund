"""Agents, their chats and chat messages."""

from __future__ import annotations

import json
from typing import Any

from storage.timestamps import utc_now_iso


class AgentsMixin:
    """Agents, their chats and chat messages."""

    def register_agent(
        self, name: str, role: str, config: dict | str = "{}", prompt_hash: str | None = None
    ) -> None:
        config_json = config if isinstance(config, str) else json.dumps(config)
        with self._lock:
            self._connection.execute(
                """
                INSERT INTO agents (name, role, config_json, prompt_hash)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                    role = excluded.role,
                    config_json = excluded.config_json,
                    prompt_hash = excluded.prompt_hash
                """,
                (name, role, config_json, prompt_hash),
            )

    def set_agent_status(
        self,
        agent: str,
        status: str,
        current_task: dict | None = None,
        ts: str | None = None,
    ) -> None:
        if status not in ("working", "waiting", "idle"):
            raise ValueError("Invalid agent status")
        ts = ts or utc_now_iso()
        with self.transaction():
            self._connection.execute(
                "INSERT INTO agents(name, role, status, current_task_json, last_activity_ts) "
                "VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET "
                "status=excluded.status, current_task_json=excluded.current_task_json, "
                "last_activity_ts=excluded.last_activity_ts",
                (agent, agent, status, json.dumps(current_task) if current_task else None, ts),
            )
            if self.event_log:
                self.event_log.append(
                    "agent.status",
                    f"agent:{agent}",
                    {"agent": agent, "status": status, "current_task": current_task, "ts": ts},
                    actor=agent,
                )

    def get_agent(self, name: str) -> dict | None:
        row = self._connection.execute("SELECT * FROM agents WHERE name = ?", (name,)).fetchone()
        return dict(row) if row else None

    def create_chat(self, agent: str, topic: str) -> int:
        with self._lock:
            self._connection.execute(
                "INSERT INTO agents(name, role) VALUES (?, ?) ON CONFLICT(name) DO NOTHING",
                (agent, agent),
            )
            self._connection.execute(
                "INSERT INTO chats (agent, topic, created_at) VALUES (?, ?, ?) "
                "ON CONFLICT(agent, topic) DO NOTHING",
                (agent, topic, utc_now_iso()),
            )
            row = self._connection.execute(
                "SELECT id FROM chats WHERE agent = ? AND topic = ?", (agent, topic)
            ).fetchone()
            return int(row["id"])

    def get_chat(self, chat_id: int) -> dict | None:
        row = self._connection.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
        return dict(row) if row else None

    def get_or_create_chat(self, agent: str, topic: str) -> int:
        return self.create_chat(agent, topic)

    def list_chats(self, agent: str | None = None) -> list[dict]:
        if agent is not None:
            rows = self._connection.execute(
                "SELECT * FROM chats WHERE agent = ? ORDER BY id", (agent,)
            ).fetchall()
        else:
            rows = self._connection.execute("SELECT * FROM chats ORDER BY id").fetchall()
        return [dict(r) for r in rows]

    def append_message(
        self,
        chat_id: int,
        author: str,
        text: str,
        kind: str = "original",
        cycle_id: int | None = None,
        ts: str | None = None,
    ) -> int:
        if kind not in ("original", "summary"):
            raise ValueError(f"Invalid message kind: {kind}")
        ts = ts or utc_now_iso()
        with self.transaction():
            cursor = self._connection.execute(
                """
                INSERT INTO messages (chat_id, author, ts, text, kind, cycle_id)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (chat_id, author, ts, text, kind, cycle_id),
            )
            message_id = int(cursor.lastrowid)
            chat = self.get_chat(chat_id)
            if self.event_log:
                self.event_log.append(
                    "chat.message",
                    f"chat:{chat_id}",
                    {
                        "chat_id": chat_id,
                        "message_id": message_id,
                        "agent": chat["agent"] if chat else None,
                        "topic": chat["topic"] if chat else None,
                        "author": author,
                        "text": text,
                        "kind": kind,
                        "cycle_id": cycle_id,
                        "ts": ts,
                    },
                    actor=author,
                )

            # Check for bridge relay subscriptions
            if chat and author not in ("bridge", "system", "user", "luca"):
                agent_name = str(chat["agent"])
                topic_name = str(chat["topic"])
                conv_ids = self.list_bridge_relay_subscriptions(agent_name, topic_name)
                if conv_ids:
                    ctx = {
                        "page": "office",
                        "ticker": topic_name,
                        "ref": {"type": "agent", "id": author},
                    }
                    for conv_id in conv_ids:
                        b_msg_id = self.append_bridge_message(
                            conversation_id=conv_id,
                            author=author,
                            kind="agent_relay",
                            text=text,
                            ts=ts,
                            context=ctx,
                        )
                        if self.event_log:
                            b_msg = self.get_bridge_message(b_msg_id)
                            if b_msg:
                                payload_msg = {
                                    "id": b_msg["id"],
                                    "conversation_id": conv_id,
                                    "author": author,
                                    "kind": "agent_relay",
                                    "text": text,
                                    "ts": ts,
                                    "context": ctx,
                                    "refs": [],
                                    "action": None,
                                }
                                self.event_log.append(
                                    "bridge.message",
                                    f"bridge_conv:{conv_id}",
                                    {"conversation_id": conv_id, "message": payload_msg},
                                    actor=author,
                                )
                        if self.on_bridge_relay:
                            self.add_on_commit(
                                lambda cid=conv_id, callback=self.on_bridge_relay: callback(cid)
                            )
                    self._connection.execute(
                        "DELETE FROM bridge_relay_subscriptions WHERE agent = ? AND topic = ?",
                        (agent_name, topic_name),
                    )
            return message_id

    def list_messages(
        self,
        chat_id: int,
        kind: str | None = None,
        limit: int | None = None,
        since_ts: str | None = None,
    ) -> list[dict]:
        query = "SELECT * FROM messages WHERE chat_id = ?"
        params: list[Any] = [chat_id]
        if kind:
            query += " AND kind = ?"
            params.append(kind)
        if since_ts:
            query += " AND ts >= ?"
            params.append(since_ts)
        query += " ORDER BY ts ASC, id ASC"
        if limit is not None:
            query += " LIMIT ?"
            params.append(limit)
        rows = self._connection.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def compact_chat(
        self,
        chat_id: int,
        summary_text: str,
        author: str = "system",
        cycle_id: int | None = None,
        ts: str | None = None,
    ) -> int:
        """Compact chat by inserting a summary message row without deleting original messages."""
        return self.append_message(
            chat_id=chat_id,
            author=author,
            text=summary_text,
            kind="summary",
            cycle_id=cycle_id,
            ts=ts,
        )
