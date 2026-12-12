"""Bridge conversations, messages, actions, relay subscriptions and briefing state."""

from __future__ import annotations

import json
from typing import Any

from storage.timestamps import utc_now_iso


class BridgeMixin:
    """Bridge conversations, messages, actions, relay subscriptions and briefing state."""

    def create_bridge_conversation(
        self,
        title: str,
        created_ts: str | None = None,
        status: str = "idle",
        archived: bool = False,
    ) -> int:
        ts = created_ts or utc_now_iso()
        with self.transaction():
            cursor = self._connection.execute(
                """
                INSERT INTO bridge_conversations (title, created_ts, updated_ts, status, archived)
                VALUES (?, ?, ?, ?, ?)
                """,
                (title, ts, ts, status, int(archived)),
            )
            conv_id = int(cursor.lastrowid)
            if self.event_log:
                conv = self.get_bridge_conversation(conv_id)
                self.event_log.append(
                    "bridge.conversation",
                    f"bridge_conv:{conv_id}",
                    {"conversation": conv},
                    actor="bridge",
                )
            return conv_id

    def get_bridge_conversation(self, conversation_id: int) -> dict | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM bridge_conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
            return dict(row) if row else None

    def update_bridge_conversation(
        self,
        conversation_id: int,
        title: str | None = None,
        status: str | None = None,
        archived: bool | None = None,
        updated_ts: str | None = None,
    ) -> None:
        sets: list[str] = []
        params: list[Any] = []
        if title is not None:
            sets.append("title = ?")
            params.append(title)
        if status is not None:
            if status not in ("idle", "thinking"):
                raise ValueError(f"Invalid bridge conversation status: {status}")
            sets.append("status = ?")
            params.append(status)
        if archived is not None:
            sets.append("archived = ?")
            params.append(int(archived))
        if updated_ts is not None:
            sets.append("updated_ts = ?")
            params.append(updated_ts)
        else:
            sets.append("updated_ts = ?")
            params.append(utc_now_iso())

        if not sets:
            return

        params.append(conversation_id)
        with self.transaction():
            self._connection.execute(
                f"UPDATE bridge_conversations SET {', '.join(sets)} WHERE id = ?",
                params,
            )
            if self.event_log:
                conv = self.get_bridge_conversation(conversation_id)
                if conv:
                    self.event_log.append(
                        "bridge.conversation",
                        f"bridge_conv:{conversation_id}",
                        {"conversation": conv},
                        actor="bridge",
                    )

    def append_bridge_message(
        self,
        conversation_id: int,
        author: str,
        kind: str,
        text: str,
        ts: str | None = None,
        context: dict | None = None,
        refs: list | None = None,
        action_id: int | None = None,
    ) -> int:
        if kind not in ("text", "agent_relay", "action", "error"):
            raise ValueError(f"Invalid bridge message kind: {kind}")
        ts = ts or utc_now_iso()
        context_json = json.dumps(context) if context is not None else None
        refs_json = json.dumps(refs) if refs is not None else None
        with self.transaction():
            cursor = self._connection.execute(
                """
                INSERT INTO bridge_messages (
                    conversation_id, author, kind, text, ts, context_json, refs_json, action_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (conversation_id, author, kind, text, ts, context_json, refs_json, action_id),
            )
            msg_id = int(cursor.lastrowid)
            self._connection.execute(
                "UPDATE bridge_conversations SET updated_ts = ? WHERE id = ?",
                (ts, conversation_id),
            )
            if self.event_log:
                action = self.get_bridge_action(action_id) if action_id else None
                self.event_log.append(
                    "bridge.message",
                    f"bridge_conv:{conversation_id}",
                    {
                        "conversation_id": conversation_id,
                        "message": {
                            "id": msg_id,
                            "conversation_id": conversation_id,
                            "author": author,
                            "kind": kind,
                            "text": text,
                            "ts": ts,
                            "context": context,
                            "refs": refs or [],
                            "action": action,
                        },
                    },
                    actor=author,
                )
            return msg_id

    def list_bridge_messages(
        self,
        conversation_id: int,
        limit: int = 100,
        before: int | None = None,
    ) -> list[dict]:
        with self._lock:
            if before is not None:
                rows = self._connection.execute(
                    """
                    SELECT * FROM bridge_messages
                    WHERE conversation_id = ? AND id < ?
                    ORDER BY id DESC LIMIT ?
                    """,
                    (conversation_id, before, limit),
                ).fetchall()
                messages = [dict(r) for r in reversed(rows)]
            else:
                rows = self._connection.execute(
                    """
                    SELECT * FROM bridge_messages
                    WHERE conversation_id = ?
                    ORDER BY id DESC LIMIT ?
                    """,
                    (conversation_id, limit),
                ).fetchall()
                messages = [dict(r) for r in reversed(rows)]
            return messages

    def get_bridge_message(self, message_id: int) -> dict | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM bridge_messages WHERE id = ?", (message_id,)
            ).fetchone()
            return dict(row) if row else None

    def create_bridge_action(
        self,
        conversation_id: int,
        command: str,
        payload: dict | str,
        summary: str,
        capital: bool = True,
        status: str = "pending",
        preview: dict | None = None,
        result_reasons: list[str] | None = None,
        created_ts: str | None = None,
    ) -> int:
        ts = created_ts or utc_now_iso()
        payload_json = payload if isinstance(payload, str) else json.dumps(payload)
        preview_json = json.dumps(preview) if preview is not None else None
        result_reasons_json = json.dumps(result_reasons or [])
        with self.transaction():
            cursor = self._connection.execute(
                """
                INSERT INTO bridge_actions (
                    conversation_id, command, payload_json, summary, capital, status,
                    preview_json, result_reasons_json, created_ts
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    conversation_id,
                    command,
                    payload_json,
                    summary,
                    int(capital),
                    status,
                    preview_json,
                    result_reasons_json,
                    ts,
                ),
            )
            action_id = int(cursor.lastrowid)
            if self.event_log:
                act = self.get_bridge_action(action_id)
                self.event_log.append(
                    "bridge.action",
                    f"bridge_action:{action_id}",
                    {"conversation_id": conversation_id, "action": act},
                    actor="bridge",
                )
            return action_id

    def get_bridge_action(self, action_id: int) -> dict | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM bridge_actions WHERE id = ?", (action_id,)
            ).fetchone()
            if not row:
                return None
            a = dict(row)
            if "payload_json" in a:
                a["payload"] = json.loads(a["payload_json"]) if a.get("payload_json") else {}
            if "preview_json" in a:
                a["preview"] = json.loads(a["preview_json"]) if a.get("preview_json") else None
            if "result_reasons_json" in a:
                a["result_reasons"] = (
                    json.loads(a["result_reasons_json"]) if a.get("result_reasons_json") else []
                )
            a["capital"] = bool(a["capital"])
            return a

    def update_bridge_action(
        self,
        action_id: int,
        status: str,
        result_reasons: list[str] | None = None,
        decided_ts: str | None = None,
        decided_by: str | None = None,
        preview: dict | None = None,
    ) -> None:
        sets = ["status = ?"]
        params: list[Any] = [status]
        if result_reasons is not None:
            sets.append("result_reasons_json = ?")
            params.append(json.dumps(result_reasons))
        if decided_ts is not None:
            sets.append("decided_ts = ?")
            params.append(decided_ts)
        if decided_by is not None:
            sets.append("decided_by = ?")
            params.append(decided_by)
        if preview is not None:
            sets.append("preview_json = ?")
            params.append(json.dumps(preview))
        params.append(action_id)

        with self.transaction():
            self._connection.execute(
                f"UPDATE bridge_actions SET {', '.join(sets)} WHERE id = ?",
                params,
            )
            if self.event_log:
                act = self.get_bridge_action(action_id)
                if act:
                    self.event_log.append(
                        "bridge.action",
                        f"bridge_action:{action_id}",
                        {"conversation_id": act["conversation_id"], "action": act},
                        actor=decided_by or "system",
                    )

    def subscribe_bridge_relay(
        self,
        agent: str,
        topic: str,
        conversation_id: int,
        ts: str | None = None,
    ) -> None:
        ts = ts or utc_now_iso()
        with self.transaction():
            self._connection.execute(
                """
                INSERT INTO bridge_relay_subscriptions (agent, topic, conversation_id, created_ts)
                VALUES (?, ?, ?, ?)
                """,
                (agent, topic, conversation_id, ts),
            )

    def list_bridge_relay_subscriptions(self, agent: str, topic: str) -> list[int]:
        with self._lock:
            rows = self._connection.execute(
                """
                SELECT DISTINCT conversation_id FROM bridge_relay_subscriptions
                WHERE agent = ? AND topic = ?
                """,
                (agent, topic),
            ).fetchall()
            return [int(r["conversation_id"]) for r in rows]

    def set_briefing_seen(self, ts: str | None = None) -> str:
        ts = ts or utc_now_iso()
        with self.transaction():
            self._connection.execute(
                """
                INSERT INTO briefing_state (key, value, updated_ts)
                VALUES ('last_seen_ts', ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts
                """,
                (ts, ts),
            )
            if self.event_log:
                self.event_log.append(
                    "briefing.updated", f"briefing:{ts}", {"since": ts}, actor="system"
                )
        return ts
