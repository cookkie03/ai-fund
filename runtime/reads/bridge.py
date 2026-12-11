"""Bridge conversations and actions."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    pass


class BridgeReads:
    """Bridge conversations and actions."""

    def bridge_conversations(
        self,
        limit: int = 50,
        q: str | None = None,
        archived: bool | None = False,
    ) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            query = """
                SELECT c.*,
                       (SELECT COUNT(*) FROM bridge_messages m WHERE m.conversation_id = c.id) AS message_count,
                       (SELECT COUNT(*) FROM bridge_actions a WHERE a.conversation_id = c.id AND a.status = 'pending') AS pending_actions
                FROM bridge_conversations c
                WHERE 1=1
            """
            params: list[Any] = []
            if archived is not None:
                query += " AND c.archived = ?"
                params.append(1 if archived else 0)
            if q and q.strip():
                pattern = f"%{q.strip()}%"
                query += " AND (c.title LIKE ? OR EXISTS (SELECT 1 FROM bridge_messages m WHERE m.conversation_id = c.id AND m.text LIKE ?))"
                params.extend([pattern, pattern])
            query += " ORDER BY c.updated_ts DESC, c.id DESC LIMIT ?"
            params.append(limit)

            rows = conn.execute(query, params).fetchall()
            result: list[dict[str, Any]] = []
            for r in rows:
                conv = dict(r)
                conv["archived"] = bool(conv["archived"])
                last_msg_row = conn.execute(
                    "SELECT author, text, ts FROM bridge_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
                    (conv["id"],),
                ).fetchone()
                conv["last_message"] = dict(last_msg_row) if last_msg_row else None
                result.append(conv)
            return result
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def bridge_conversation(
        self,
        id: int,
        limit: int = 100,
        before: int | None = None,
    ) -> dict[str, Any] | None:
        conn = self._get_connection()
        try:
            row = conn.execute("SELECT * FROM bridge_conversations WHERE id = ?", (id,)).fetchone()
            if not row:
                return None
            conv = dict(row)
            conv["archived"] = bool(conv["archived"])

            if before is not None:
                msg_rows = conn.execute(
                    """
                    SELECT * FROM (
                        SELECT * FROM bridge_messages
                        WHERE conversation_id = ? AND id < ?
                        ORDER BY id DESC LIMIT ?
                    ) ORDER BY id ASC
                    """,
                    (id, before, limit),
                ).fetchall()
            else:
                msg_rows = conn.execute(
                    """
                    SELECT * FROM (
                        SELECT * FROM bridge_messages
                        WHERE conversation_id = ?
                        ORDER BY id DESC LIMIT ?
                    ) ORDER BY id ASC
                    """,
                    (id, limit),
                ).fetchall()

            messages: list[dict[str, Any]] = []
            for mr in msg_rows:
                m = dict(mr)
                m["context"] = json.loads(m["context_json"]) if m.get("context_json") else None
                m["refs"] = json.loads(m["refs_json"]) if m.get("refs_json") else []
                action_id = m.get("action_id")
                action_dict = None
                if action_id:
                    act_row = conn.execute("SELECT * FROM bridge_actions WHERE id = ?", (action_id,)).fetchone()
                    if act_row:
                        action_dict = dict(act_row)
                        action_dict["payload"] = json.loads(action_dict["payload_json"]) if action_dict.get("payload_json") else {}
                        action_dict["preview"] = json.loads(action_dict["preview_json"]) if action_dict.get("preview_json") else None
                        action_dict["result_reasons"] = json.loads(action_dict["result_reasons_json"]) if action_dict.get("result_reasons_json") else []
                        action_dict["capital"] = bool(action_dict["capital"])
                        action_dict.pop("payload_json", None)
                        action_dict.pop("preview_json", None)
                        action_dict.pop("result_reasons_json", None)
                m["action"] = action_dict
                m.pop("context_json", None)
                m.pop("refs_json", None)
                m.pop("action_id", None)
                messages.append(m)

            conv["messages"] = messages
            return conv
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def bridge_actions(
        self,
        status: str | None = None,
        conversation_id: int | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            query = "SELECT * FROM bridge_actions WHERE 1=1"
            params: list[Any] = []
            if status:
                statuses = [s.strip() for s in status.split(",") if s.strip()]
                if len(statuses) == 1:
                    query += " AND status = ?"
                    params.append(statuses[0])
                elif len(statuses) > 1:
                    placeholders = ", ".join("?" for _ in statuses)
                    query += f" AND status IN ({placeholders})"
                    params.extend(statuses)
            if conversation_id is not None:
                query += " AND conversation_id = ?"
                params.append(conversation_id)
            query += " ORDER BY id DESC LIMIT ?"
            params.append(limit)
            rows = conn.execute(query, params).fetchall()
            actions: list[dict[str, Any]] = []
            for r in rows:
                a = dict(r)
                a["payload"] = json.loads(a["payload_json"]) if a.get("payload_json") else {}
                a["preview"] = json.loads(a["preview_json"]) if a.get("preview_json") else None
                a["result_reasons"] = json.loads(a["result_reasons_json"]) if a.get("result_reasons_json") else []
                a["capital"] = bool(a["capital"])
                a.pop("payload_json", None)
                a.pop("preview_json", None)
                a.pop("result_reasons_json", None)
                actions.append(a)
            return actions
        finally:
            if self.db_path != ":memory:":
                conn.close()
