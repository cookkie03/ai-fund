"""Collect the last N hours of runtime evidence into one Markdown bundle.

Runs inside the engine container (``docker compose exec -T engine
/app/.venv/bin/python - < collect.py``) and prints the bundle on stdout.
Read-only: every database is opened with ``mode=ro``. Secrets never leave the
container: the control DB secrets table is not read, and the output is passed
through a redaction filter on the host as well.
"""

from __future__ import annotations

import json
import os
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

HOURS = int(os.environ.get("REVIEW_HOURS", "24"))
DATA = Path(os.environ.get("REVIEW_DATA_DIR", "/data"))
NOW = datetime.now(UTC)
SINCE = (NOW - timedelta(hours=HOURS)).isoformat()
TRUNC = 300


def short(value: object, limit: int = TRUNC) -> str:
    text = value if isinstance(value, str) else json.dumps(value, default=str)
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[:limit] + "…"


def ro(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def has_table(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone() is not None


def rows(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
    try:
        return conn.execute(sql, params).fetchall()
    except sqlite3.Error as exc:
        print(f"\n> query failed: {short(sql, 120)} -> {exc}\n")
        return []


def table(headers: list[str], data: list[list[object]]) -> None:
    if not data:
        print("_none_\n")
        return
    print("| " + " | ".join(headers) + " |")
    print("|" + "---|" * len(headers))
    for r in data:
        print("| " + " | ".join(short(c, 160).replace("|", "/") for c in r) + " |")
    print()


def accounts() -> list[tuple[str, str, Path]]:
    control = DATA / "control.db"
    found: list[tuple[str, str, Path]] = []
    if control.is_file():
        with ro(control) as conn:
            for r in rows(conn, "SELECT id, name, db_path FROM accounts ORDER BY id"):
                found.append((r["id"], r["name"], Path(r["db_path"])))
    if not found and (DATA / "trading-agent.db").is_file():
        found.append(("legacy", "legacy", DATA / "trading-agent.db"))
    return found


def account_section(acc_id: str, name: str, db: Path) -> None:
    print(f"## Account {acc_id} ({name})\n")
    if not db.is_file():
        print(f"Database file missing: `{db}`\n")
        return
    sizes = {p.name: p.stat().st_size for p in db.parent.glob(db.name + "*") if p.is_file()}
    print("DB files (bytes): " + ", ".join(f"{k}={v}" for k, v in sorted(sizes.items())) + "\n")
    conn = ro(db)

    print("### Event counts by type\n")
    table(["type", "count", "last"], [list(r) for r in rows(conn,
        "SELECT type, COUNT(*), MAX(ts) FROM events WHERE ts >= ? GROUP BY type ORDER BY 2 DESC", (SINCE,))])

    print("### Rare events (types with at most 40 occurrences), full timeline\n")
    rare = rows(conn, """
        SELECT ts, type, actor, subject, payload FROM events
        WHERE ts >= ? AND type IN (
            SELECT type FROM events WHERE ts >= ? GROUP BY type HAVING COUNT(*) <= 40)
        ORDER BY ts""", (SINCE, SINCE))
    table(["ts", "type", "actor", "subject", "payload"], [list(r) for r in rare[-400:]])

    print("### Jobs (job.ran payloads)\n")
    jobs: dict[str, list[str]] = {}
    for r in rows(conn, "SELECT ts, payload FROM events WHERE type='job.ran' AND ts >= ?", (SINCE,)):
        try:
            job = json.loads(r["payload"]).get("job") or json.loads(r["payload"]).get("name") or "?"
        except (ValueError, AttributeError):
            job = "?"
        jobs.setdefault(str(job), []).append(r["ts"])
    table(["job", "runs", "first", "last"], [[k, len(v), min(v), max(v)] for k, v in sorted(jobs.items())])
    print("Note: `portfolio_sync` no longer records `job.ran` (it runs every 15/60 s); its activity is the "
          "`portfolio.synced` event, which is written only when the broker state changed.\n")

    print("### Analysis cycles opened in the window\n")
    table(["id", "ticker", "status", "opened", "closed", "outcome", "budget"], [list(r) for r in rows(conn,
        "SELECT id, ticker, status, opened_ts, closed_ts, outcome, budget_used_json FROM cycles "
        "WHERE opened_ts >= ? OR status = 'open' ORDER BY id", (SINCE,))])

    print("### Scheduled tasks: status counts, and anything overdue, failed or retried\n")
    table(["status", "count"], [list(r) for r in rows(conn,
        "SELECT status, COUNT(*) FROM scheduled_tasks GROUP BY status")])
    table(["id", "agent", "chat", "when", "source", "status", "attempts", "next_attempt", "reason"], [list(r) for r in rows(conn, """
        SELECT id, agent, chat, when_ts, source, status, attempts, next_attempt_ts, reason FROM scheduled_tasks
        WHERE (status = 'pending' AND when_ts < ?) OR status NOT IN ('pending','delivered','merged')
           OR attempts > 1 ORDER BY id DESC LIMIT 60""", ((NOW - timedelta(minutes=15)).isoformat(),))])

    print("### Proposals in the window\n")
    table(["id", "ticker", "agent", "status", "direction", "conviction", "size", "rr", "submitted", "decided_by", "reason"],
          [list(r) for r in rows(conn, """
        SELECT id, ticker, agent, status, direction, conviction, sizing_fraction, risk_reward,
               submitted_ts, decided_by, reason FROM proposals WHERE submitted_ts >= ? ORDER BY id""", (SINCE,))])

    print("### Orders (window, plus every non-terminal order) and their events\n")
    orders = rows(conn, """
        SELECT id, ticker, side, approval_status, status, client_order_id, broker_order_id, created_ts, draft_json
        FROM orders WHERE created_ts >= ? OR status IN ('pending','submitted','submitting','queued','deferred')
        ORDER BY id""", (SINCE,))
    table(["id", "ticker", "side", "approval", "status", "client_id", "broker_id", "created", "draft"], [list(r) for r in orders])
    if orders:
        ids = tuple(r["id"] for r in orders)
        marks = ",".join("?" * len(ids))
        table(["order", "ts", "event", "detail"], [list(r) for r in rows(conn,
            f"SELECT order_id, ts, event, detail_json FROM order_events WHERE order_id IN ({marks}) ORDER BY id", ids)])

    print("### Tool errors grouped\n")
    table(["agent", "tool", "error", "count", "last"], [list(r) for r in rows(conn, """
        SELECT agent, tool, substr(error, 1, 220), COUNT(*), MAX(ts) FROM tool_calls
        WHERE ts >= ? AND error IS NOT NULL AND error != '' GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 60""", (SINCE,))])

    print("### Tool usage\n")
    table(["tool", "calls", "errors", "avg_ms", "max_ms"], [list(r) for r in rows(conn, """
        SELECT tool, COUNT(*), SUM(error IS NOT NULL AND error != ''), CAST(AVG(duration_ms) AS INT), MAX(duration_ms)
        FROM tool_calls WHERE ts >= ? GROUP BY tool ORDER BY 2 DESC""", (SINCE,))])

    print("### LLM calls per agent and model\n")
    table(["agent", "model", "calls", "tokens_in", "tokens_out", "cost", "avg_ms", "max_ms"], [list(r) for r in rows(conn, """
        SELECT agent, model, COUNT(*), SUM(tokens_in), SUM(tokens_out), ROUND(SUM(cost), 4),
               CAST(AVG(duration_ms) AS INT), MAX(duration_ms)
        FROM llm_calls WHERE ts >= ? GROUP BY 1, 2 ORDER BY 3 DESC""", (SINCE,))])

    print("### Agents (status and last activity)\n")
    table(["name", "status", "last_activity", "current_task"], [list(r) for r in rows(conn,
        "SELECT name, status, last_activity_ts, current_task_json FROM agents ORDER BY name")])

    print("### Inbox entries in the window\n")
    table(["ts", "kind", "text", "read"], [list(r) for r in rows(conn,
        "SELECT ts, kind, text, read FROM inbox WHERE ts >= ? ORDER BY ts", (SINCE,))])

    print("### Portfolio\n")
    snap = rows(conn, "SELECT ts, equity, cash, positions_json FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1")
    stats = rows(conn, "SELECT COUNT(*), MIN(equity), MAX(equity) FROM portfolio_snapshots WHERE ts >= ?", (SINCE,))
    if stats:
        print(f"Snapshots in window: {stats[0][0]}, equity range {stats[0][1]} – {stats[0][2]}\n")
    if snap:
        print(f"Latest snapshot {snap[0]['ts']}: equity {snap[0]['equity']}, cash {snap[0]['cash']}, "
              f"positions {short(snap[0]['positions_json'], 1200)}\n")

    print("### Data freshness\n")
    fresh = []
    for t, col in (("prices_ohlcv", "fetched_at"), ("news", "fetched_at"), ("fundamentals", "fetched_at"),
                   ("macro_series", "fetched_at"), ("econ_calendar", "fetched_at"), ("insider", "fetched_at"),
                   ("ratings", "fetched_at"), ("earnings", "fetched_at"), ("sector_performance", "fetched_at")):
        if has_table(conn, t):
            r = rows(conn, f"SELECT MAX({col}), SUM(stale), COUNT(*) FROM {t}")
            if r:
                fresh.append([t, r[0][0], r[0][1], r[0][2]])
    table(["table", "last_fetch", "stale_rows", "rows"], fresh)
    if has_table(conn, "news_sources"):
        table(["provider", "name", "enabled", "status", "last_fetch", "last_error"], [list(r) for r in rows(conn,
            "SELECT provider, name, enabled, status, last_fetch_ts, last_error FROM news_sources")])

    print("### Watchlist and system state\n")
    table(["ticker", "added", "by", "note"], [list(r) for r in rows(conn,
        "SELECT ticker, added_ts, added_by, note FROM watchlist ORDER BY ticker")])
    table(["key", "value", "updated"], [list(r) for r in rows(conn, "SELECT key, value, updated_ts FROM system_state")])

    print("### Settings and risk-limit changes in the window\n")
    for t in ("settings_versions", "risk_limits_versions"):
        if has_table(conn, t):
            table(["version", "ts", "actor", "reason", "before", "after"], [list(r) for r in rows(conn,
                f"SELECT version, ts, actor, reason, before_json, after_json FROM {t} WHERE ts >= ?", (SINCE,))])

    print("### Agent conversation excerpts (system and Portfolio Manager messages, plus every message of the last 3 cycles)\n")
    last_cycles = [r[0] for r in rows(conn, "SELECT id FROM cycles ORDER BY id DESC LIMIT 3")]
    marks = ",".join("?" * len(last_cycles)) or "NULL"
    msgs = rows(conn, f"""
        SELECT m.ts, m.cycle_id, c.agent || '/' || c.topic, m.author, m.kind, m.text
        FROM messages m LEFT JOIN chats c ON c.id = m.chat_id
        WHERE m.ts >= ? AND (m.author IN ('system','portfolio_manager') OR m.cycle_id IN ({marks}))
        ORDER BY m.ts""", (SINCE, *last_cycles))
    table(["ts", "cycle", "chat", "author", "kind", "text"], [list(r) for r in msgs[-250:]])
    conn.close()


def main() -> None:
    print(f"# ai-fund runtime evidence, last {HOURS} h (generated {NOW.isoformat()})\n")
    print(f"Window start: {SINCE}\n")
    for acc_id, name, db in accounts():
        account_section(acc_id, name, db)


if __name__ == "__main__":
    main()
