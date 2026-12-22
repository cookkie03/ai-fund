"""Portfolio performance reads: equity window, benchmark comparison, per-ticker attribution and drawdown history."""

from __future__ import annotations

import sqlite3
from collections import defaultdict
from datetime import datetime
from typing import Any

from analysis.portfolio_metrics import TradeStat, compute_performance, period_start
from analysis.trade_results import trade_pnl, trade_r_multiple
from runtime.portfolio import (
    UNKNOWN_SECTOR,
    iso,
    open_positions,
    sector_map,
)


def _closed_trades(conn: sqlite3.Connection, start: datetime | None) -> list[sqlite3.Row]:
    if start is None:
        return conn.execute("SELECT * FROM trades WHERE closed_ts IS NOT NULL").fetchall()
    return conn.execute(
        "SELECT * FROM trades WHERE closed_ts IS NOT NULL AND closed_ts >= ?", (iso(start),)
    ).fetchall()


def _equity_window(conn: sqlite3.Connection, start: datetime | None) -> list[tuple[str, float]]:
    rows: list[tuple[str, float]] = []
    if start is not None:
        base = conn.execute(
            "SELECT ts, equity FROM portfolio_snapshots WHERE ts <= ? ORDER BY ts DESC LIMIT 1",
            (iso(start),),
        ).fetchone()
        if base:
            rows.append((base["ts"], float(base["equity"])))
        q = conn.execute(
            "SELECT ts, equity FROM portfolio_snapshots WHERE ts > ? ORDER BY ts ASC", (iso(start),)
        ).fetchall()
    else:
        q = conn.execute("SELECT ts, equity FROM portfolio_snapshots ORDER BY ts ASC").fetchall()
    rows.extend((r["ts"], float(r["equity"])) for r in q)
    return rows


def _benchmark_points(
    conn: sqlite3.Connection, ticker: str, start: datetime | None
) -> list[tuple[str, float]]:
    sql = "SELECT ts, c FROM prices_ohlcv WHERE symbol = ? AND interval = '1d'"
    params: list[Any] = [ticker.upper()]
    if start is not None:
        sql += " AND ts >= ?"
        params.append(iso(start))
    sql += " ORDER BY ts ASC"
    try:
        return [(r["ts"], float(r["c"])) for r in conn.execute(sql, params).fetchall()]
    except sqlite3.Error:
        return []


def performance(
    conn: sqlite3.Connection, now: datetime, period: str, benchmark: str | None = "SPY"
) -> dict[str, Any]:
    start = period_start(period, now)
    points = _equity_window(conn, start)
    stats = []
    for t in _closed_trades(conn, start):
        pnl = trade_pnl(t)
        if pnl is not None:
            stats.append(TradeStat(pnl=pnl, r_multiple=trade_r_multiple(t, pnl)))
    bench = None
    if benchmark:
        bench = (benchmark.upper(), _benchmark_points(conn, benchmark, start))
    perf = compute_performance(points, stats, benchmark=bench)
    positions = open_positions(conn, now)
    return {
        "period": period.upper(),
        "from": points[0][0] if points else iso(start),
        "to": points[-1][0] if points else iso(now),
        "observations": perf.pop("observations"),
        "return_fraction": perf.pop("return_fraction"),
        "realized_pnl": perf.pop("realized_pnl"),
        "unrealized_pnl": sum(p["unrealized_pnl"] for p in positions),
        **perf,
    }


def attribution(conn: sqlite3.Connection, now: datetime, period: str) -> dict[str, Any]:
    start = period_start(period, now)
    points = _equity_window(conn, start)
    base = points[0][1] if points else None
    sectors = sector_map(conn)
    by_pos: dict[str, float] = defaultdict(float)
    by_sector: dict[str, float] = defaultdict(float)
    by_agent: dict[str, list[float]] = defaultdict(lambda: [0.0, 0])

    for t in _closed_trades(conn, start):
        pnl = trade_pnl(t)
        if pnl is None:
            continue
        ticker = t["ticker"].upper()
        by_pos[ticker] += pnl
        by_sector[sectors.get(ticker, UNKNOWN_SECTOR)] += pnl
        agent = t["proposed_by"] or "unknown"
        by_agent[agent][0] += pnl
        by_agent[agent][1] += 1
    for p in open_positions(conn, now):
        by_pos[p["ticker"]] += p["unrealized_pnl"]
        by_sector[p["sector"]] += p["unrealized_pnl"]
        agent = p["proposed_by"] or "unknown"
        by_agent[agent][0] += p["unrealized_pnl"]
        by_agent[agent][1] += 1

    def frac(pnl: float) -> float | None:
        return pnl / base if base else None

    def rows(d: dict[str, float], key: str) -> list[dict[str, Any]]:
        return [
            {key: k, "pnl": v, "contribution_fraction": frac(v)}
            for k, v in sorted(d.items(), key=lambda kv: -kv[1])
        ]

    return {
        "by_position": rows(by_pos, "ticker"),
        "by_sector": rows(by_sector, "sector"),
        "by_agent": [
            {"agent": a, "pnl": v[0], "contribution_fraction": frac(v[0]), "trades": int(v[1])}
            for a, v in sorted(by_agent.items(), key=lambda kv: -kv[1][0])
        ],
    }


def equity_history_with_drawdown(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Adds `drawdown_fraction` (equity / historical peak - 1) to each point."""
    peak = 0.0
    out = []
    for r in rows:
        peak = max(peak, float(r["equity"]))
        out.append({**r, "drawdown_fraction": float(r["equity"]) / peak - 1.0 if peak else 0.0})
    return out
