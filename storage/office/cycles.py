"""Scheduled tasks and the analysis cycles they open."""

from __future__ import annotations

import json

from storage.timestamps import utc_now_iso


class CyclesMixin:
    """Scheduled tasks and the analysis cycles they open."""

    def enqueue_scheduled_task(
        self,
        agent: str,
        chat: str,
        when_ts: str,
        source: str,
        reason: str,
        data: dict | str = "{}",
        status: str = "pending",
    ) -> int:
        data_json = data if isinstance(data, str) else json.dumps(data)
        cursor = self._connection.execute(
            """
            INSERT INTO scheduled_tasks (
                agent, chat, when_ts, source, reason, data_json, status, attempts
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, 0)
            """,
            (agent, chat, when_ts, source, reason, data_json, status),
        )
        return int(cursor.lastrowid)

    def next_due_ts(self) -> str | None:
        """Return earliest due timestamp of any pending scheduled task."""
        row = self._connection.execute(
            """
            SELECT MIN(COALESCE(next_attempt_ts, when_ts))
            FROM scheduled_tasks
            WHERE status = 'pending'
            """
        ).fetchone()
        return row[0] if row and row[0] is not None else None

    def scheduled_task_data(self, source: str, data_like: str) -> list[dict]:
        """The data of the tasks of one source, in any status, whose data JSON matches ``data_like``."""
        rows = self._connection.execute(
            "SELECT data_json FROM scheduled_tasks WHERE source = ? AND data_json LIKE ?", (source, data_like)
        ).fetchall()
        return [json.loads(row["data_json"]) for row in rows]

    def due_scheduled_tasks(self, now_ts: str | None = None, limit: int = 50) -> list[dict]:
        ts = now_ts or utc_now_iso()
        rows = self._connection.execute(
            """
            SELECT * FROM scheduled_tasks
            WHERE status = 'pending' AND when_ts <= ?
              AND (next_attempt_ts IS NULL OR next_attempt_ts <= ?)
            ORDER BY when_ts ASC, id ASC
            LIMIT ?
            """,
            (ts, ts, limit),
        ).fetchall()
        return [dict(r) for r in rows]

    def mark_scheduled_task(
        self,
        task_id: int,
        status: str,
        next_attempt_ts: str | None = None,
        merged_into: int | None = None,
    ) -> None:
        if status not in ("pending", "delivered", "merged", "failed", "cancelled"):
            raise ValueError(f"Invalid scheduled task status: {status}")
        self._connection.execute(
            """
            UPDATE scheduled_tasks
            SET status = ?,
                attempts = attempts + (CASE WHEN ? IN ('delivered', 'failed') THEN 1 ELSE 0 END),
                next_attempt_ts = ?,
                merged_into = ?
            WHERE id = ?
            """,
            (status, status, next_attempt_ts, merged_into, task_id),
        )

    def cancel_pending_task(self, task_id: int) -> bool:
        """Cancel a task; False when it is not in the queue any more."""
        return self._connection.execute(
            "UPDATE scheduled_tasks SET status = 'cancelled', next_attempt_ts = NULL WHERE id = ? AND status = 'pending'",
            (task_id,),
        ).rowcount == 1

    def move_pending_task(self, task_id: int, when_ts: str) -> bool:
        """Give a task a new time, also when it was waiting for a retry; False when it is not in the queue any more."""
        return self._connection.execute(
            "UPDATE scheduled_tasks SET when_ts = ?, next_attempt_ts = NULL WHERE id = ? AND status = 'pending'",
            (when_ts, task_id),
        ).rowcount == 1

    def record_failed_delivery(self, task_id: int, next_attempt_ts: str, max_attempts: int) -> bool:
        """Count a failed delivery: the task waits for the next attempt, or ends 'failed' after the last one.

        Returns True when it gave up.
        """
        self._connection.execute(
            """
            UPDATE scheduled_tasks
            SET attempts = attempts + 1,
                status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
                next_attempt_ts = CASE WHEN attempts + 1 >= ? THEN NULL ELSE ? END
            WHERE id = ? AND status IN ('pending', 'delivered')
            """,
            (max_attempts, max_attempts, next_attempt_ts, task_id),
        )
        return self.get_scheduled_task(task_id)["status"] == "failed"

    def get_scheduled_task(self, task_id: int) -> dict | None:
        row = self._connection.execute(
            "SELECT * FROM scheduled_tasks WHERE id = ?", (task_id,)
        ).fetchone()
        return dict(row) if row else None

    def open_cycle(
        self,
        ticker: str,
        status: str = "open",
        opened_ts: str | None = None,
        budget_used: dict | str = "{}",
    ) -> int:
        opened_ts = opened_ts or utc_now_iso()
        budget_json = budget_used if isinstance(budget_used, str) else json.dumps(budget_used)
        with self._lock:
            cursor = self._connection.execute(
                "INSERT INTO cycles (ticker, status, opened_ts, budget_used_json) VALUES (?, ?, ?, ?)",
                (ticker, status, opened_ts, budget_json),
            )
            return int(cursor.lastrowid)

    def close_cycle(
        self,
        cycle_id: int,
        outcome: str,
        closed_ts: str | None = None,
        budget_used: dict | str | None = None,
    ) -> None:
        with self._lock:
            closed_ts = closed_ts or utc_now_iso()
            if budget_used is not None:
                budget_json = (
                    budget_used if isinstance(budget_used, str) else json.dumps(budget_used)
                )
                self._connection.execute(
                    """
                    UPDATE cycles
                    SET status = 'closed', outcome = ?, closed_ts = ?, budget_used_json = ?
                    WHERE id = ?
                    """,
                    (outcome, closed_ts, budget_json, cycle_id),
                )
            else:
                self._connection.execute(
                    """
                    UPDATE cycles
                    SET status = 'closed', outcome = ?, closed_ts = ?
                    WHERE id = ?
                    """,
                    (outcome, closed_ts, cycle_id),
                )

    def get_cycle(self, cycle_id: int) -> dict | None:
        row = self._connection.execute("SELECT * FROM cycles WHERE id = ?", (cycle_id,)).fetchone()
        return dict(row) if row else None

    def get_active_cycle(self, ticker: str) -> dict | None:
        row = self._connection.execute(
            "SELECT * FROM cycles WHERE ticker = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
            (ticker,),
        ).fetchone()
        return dict(row) if row else None

    def count_open_cycles(self) -> int:
        """Number of cycles currently open; the scheduler uses it for free slots."""
        row = self._connection.execute(
            "SELECT COUNT(*) FROM cycles WHERE status = 'open'"
        ).fetchone()
        return int(row[0]) if row else 0

    def list_open_cycles(self) -> list[dict]:
        """All open cycles ordered by id (startup reconciliation and diagnostics)."""
        rows = self._connection.execute(
            "SELECT * FROM cycles WHERE status = 'open' ORDER BY id ASC"
        ).fetchall()
        return [dict(r) for r in rows]

    def agents_working_on_cycle(self, cycle_id: int) -> list[str]:
        """Agents whose current task belongs to ``cycle_id`` (for returning them idle)."""
        compact = f'%"cycle_id":{int(cycle_id)}%'
        spaced = f'%"cycle_id": {int(cycle_id)}%'
        rows = self._connection.execute(
            """
            SELECT name FROM agents
            WHERE status = 'working'
              AND current_task_json IS NOT NULL
              AND (current_task_json LIKE ? OR current_task_json LIKE ?)
            ORDER BY name
            """,
            (compact, spaced),
        ).fetchall()
        return [str(r["name"]) for r in rows]

    def working_agent_names(self) -> list[str]:
        rows = self._connection.execute(
            "SELECT name FROM agents WHERE status = 'working' ORDER BY name"
        ).fetchall()
        return [str(r["name"]) for r in rows]
