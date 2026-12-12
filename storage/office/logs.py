"""Compressed blobs and the LLM, tool and CLI call logs that reference them."""

from __future__ import annotations

import hashlib
import json
import zlib

from storage.timestamps import utc_now_iso


class LogsMixin:
    """Compressed blobs and the LLM, tool and CLI call logs that reference them."""

    def put_blob(self, data: str | bytes) -> str:
        """Store zlib-compressed data deduplicated by sha256 hash. Returns hash."""
        raw_bytes = data.encode("utf-8") if isinstance(data, str) else data
        digest = hashlib.sha256(raw_bytes).hexdigest()
        compressed = zlib.compress(raw_bytes)
        self._connection.execute(
            """
            INSERT OR IGNORE INTO blobs (hash, compressed)
            VALUES (?, ?)
            """,
            (digest, compressed),
        )
        return digest

    def get_blob(self, blob_hash: str) -> bytes | None:
        row = self._connection.execute(
            "SELECT compressed FROM blobs WHERE hash = ?", (blob_hash,)
        ).fetchone()
        if not row:
            return None
        return zlib.decompress(row["compressed"])

    def get_blob_text(self, blob_hash: str) -> str | None:
        raw = self.get_blob(blob_hash)
        if raw is None:
            return None
        return raw.decode("utf-8")

    def log_llm_call(
        self,
        agent: str,
        model: str,
        tokens_in: int,
        tokens_out: int,
        cost: float,
        duration_ms: int,
        chat_id: int | None = None,
        prompt_hash: str | None = None,
        prompt_text: str | None = None,
        response_text: str | None = None,
        prompt_blob: str | None = None,
        response_blob: str | None = None,
        ts: str | None = None,
    ) -> int:
        ts = ts or utc_now_iso()
        if prompt_text is not None and prompt_blob is None:
            prompt_blob = self.put_blob(prompt_text)
        if response_text is not None and response_blob is None:
            response_blob = self.put_blob(response_text)

        cursor = self._connection.execute(
            """
            INSERT INTO llm_calls (
                ts, agent, chat_id, model, prompt_hash, tokens_in,
                tokens_out, cost, duration_ms, prompt_blob, response_blob
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                ts,
                agent,
                chat_id,
                model,
                prompt_hash,
                tokens_in,
                tokens_out,
                cost,
                duration_ms,
                prompt_blob,
                response_blob,
            ),
        )
        return int(cursor.lastrowid)

    def log_tool_call(
        self,
        agent: str,
        tool: str,
        params: dict | str = "{}",
        result: dict | str = "{}",
        error: str | None = None,
        chat_id: int | None = None,
        ts: str | None = None,
        duration_ms: int | None = None,
        cycle_id: int | None = None,
        compacted: bool = False,
    ) -> int:
        ts = ts or utc_now_iso()
        params_json = params if isinstance(params, str) else json.dumps(params)
        result_json = result if isinstance(result, str) else json.dumps(result)
        with self.transaction():
            cursor = self._connection.execute(
                """
                INSERT INTO tool_calls (
                    ts, agent, chat_id, tool, params_json, result_json, error,
                    duration_ms, cycle_id, compacted
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    ts,
                    agent,
                    chat_id,
                    tool,
                    params_json,
                    result_json,
                    error,
                    duration_ms,
                    cycle_id,
                    int(compacted),
                ),
            )
            call_id = int(cursor.lastrowid)
            if self.event_log:
                chat = self.get_chat(chat_id) if chat_id is not None else None
                self.event_log.append(
                    "tool.called",
                    f"tool:{call_id}",
                    {
                        "id": call_id,
                        "agent": agent,
                        "tool": tool,
                        "chat_id": chat_id,
                        "topic": chat["topic"] if chat else None,
                        "cycle_id": cycle_id,
                        "duration_ms": duration_ms,
                        "success": error is None,
                        "error": error,
                        "ts": ts,
                        "compacted": compacted,
                    },
                    actor=agent,
                )
            return call_id

    def log_cli_command(self, command: str, args: dict | str = "{}", ts: str | None = None) -> int:
        ts = ts or utc_now_iso()
        args_json = args if isinstance(args, str) else json.dumps(args)
        cursor = self._connection.execute(
            """
            INSERT INTO cli_commands (ts, command, args_json)
            VALUES (?, ?, ?)
            """,
            (ts, command, args_json),
        )
        return int(cursor.lastrowid)
