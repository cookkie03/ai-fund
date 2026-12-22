"""The briefing: what changed since the operator last looked."""

from __future__ import annotations

import json
from datetime import timedelta
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    pass


class BriefingReads:
    """The briefing: what changed since the operator last looked."""

    def briefing(self, since: str | None = None, write_summary: bool = True) -> dict[str, Any]:
        """What changed since ``since``; ``write_summary=False`` shows only a summary already written.

        Writing one calls the Bridge LLM, which spends its budget, and saves the text.
        """
        conn = self._get_connection()
        try:
            now_dt = self._now()
            now_iso = now_dt.isoformat().replace("+00:00", "Z")

            if not since:
                row_seen = conn.execute("SELECT value FROM briefing_state WHERE key = 'last_seen_ts'").fetchone()
                if row_seen and row_seen["value"]:
                    since_ts = str(row_seen["value"])
                else:
                    since_ts = (now_dt - timedelta(hours=24)).isoformat().replace("+00:00", "Z")
            else:
                since_ts = since

            # 1. Portfolio stats
            port = self.portfolio()
            portfolio_data = None
            if port:
                val = float(port.equity)
                snap = conn.execute(
                    "SELECT equity FROM portfolio_snapshots WHERE ts <= ? ORDER BY ts DESC LIMIT 1",
                    (since_ts,),
                ).fetchone()
                if snap:
                    base_eq = float(snap["equity"])
                    change = val - base_eq
                    chg_frac = (change / base_eq) if base_eq > 0 else 0.0
                else:
                    summary = self.portfolio_summary()
                    change = float(
                        (summary.get("realized_pnl_today") or 0.0) + (summary.get("unrealized_pnl") or 0.0)
                    )
                    base = val - change
                    chg_frac = (change / base) if base > 0 else 0.0
                portfolio_data = {
                    "value": round(val, 2),
                    "change": round(change, 2),
                    "change_fraction": round(chg_frac, 4),
                }

            items: list[dict[str, Any]] = []

            # 2. Trades
            trade_rows = conn.execute(
                """
                SELECT id, ticker, CASE WHEN closed_ts IS NULL THEN 'open' ELSE 'closed' END AS status,
                       qty, entry_price, exit_price, realized_pnl, opened_ts, closed_ts
                FROM trades
                WHERE opened_ts >= ? OR (closed_ts IS NOT NULL AND closed_ts >= ?)
                ORDER BY COALESCE(closed_ts, opened_ts) DESC LIMIT 50
                """,
                (since_ts, since_ts),
            ).fetchall()
            for tr in trade_rows:
                ts_val = tr["closed_ts"] or tr["opened_ts"]
                pnl_str = f" P&L: {round(float(tr['realized_pnl']), 2)}" if tr["realized_pnl"] is not None else ""
                items.append({
                    "id": f"trade-{tr['id']}",
                    "type": "trade",
                    "ts": ts_val,
                    "title": f"Trade {tr['ticker']} {tr['status']} ({tr['qty']} @ {tr['entry_price'] or 0}){pnl_str}",
                    "detail": f"Exit: {tr['exit_price']}" if tr["exit_price"] else None,
                    "ticker": tr["ticker"],
                    "ref": {"type": "trade", "id": int(tr["id"])},
                    "severity": "info",
                })

            # 3. Orders pending approval
            ord_rows = self.orders(status="pending", limit=50)
            for o in ord_rows:
                items.append({
                    "id": f"order-pending-{o.id}",
                    "type": "order_pending",
                    "ts": o.created_ts,
                    "title": f"Pending order: {o.ticker} {o.side} {o.qty}",
                    "detail": f"{o.order_type} limit {o.limit_price}" if o.limit_price else o.order_type,
                    "ticker": o.ticker,
                    "ref": {"type": "order", "id": int(o.id)},
                    "severity": "attention",
                })

            # 4. Proposals pending
            prop_pending = conn.execute(
                """
                SELECT id, ticker, agent, direction, conviction, submitted_ts, reason
                FROM proposals
                WHERE status = 'pending'
                ORDER BY id DESC LIMIT 50
                """
            ).fetchall()
            for p in prop_pending:
                items.append({
                    "id": f"proposal-pending-{p['id']}",
                    "type": "proposal_pending",
                    "ts": p["submitted_ts"],
                    "title": f"Proposal pending: {p['ticker']} ({p['direction']})",
                    "detail": p["reason"],
                    "ticker": p["ticker"],
                    "ref": {"type": "proposal", "id": int(p["id"])},
                    "severity": "attention",
                })

            # 5. Proposals decided
            prop_decided = conn.execute(
                """
                SELECT id, ticker, agent, status, direction, decided_ts, decided_by, decision_reason
                FROM proposals
                WHERE status IN ('accepted', 'rejected', 'deferred') AND decided_ts >= ?
                ORDER BY decided_ts DESC LIMIT 50
                """,
                (since_ts,),
            ).fetchall()
            for p in prop_decided:
                items.append({
                    "id": f"proposal-decided-{p['id']}",
                    "type": "proposal_decided",
                    "ts": p["decided_ts"],
                    "title": f"Proposal {p['ticker']} {p['status']} by {p['decided_by'] or 'PM'}",
                    "detail": p["decision_reason"] or "No reason recorded",
                    "ticker": p["ticker"],
                    "ref": {"type": "proposal", "id": int(p["id"])},
                    "severity": "info",
                })

            # 6. Alerts
            alert_rows = conn.execute(
                """
                SELECT id, text, ts FROM inbox
                WHERE kind = 'alert' AND ts >= ?
                ORDER BY id DESC LIMIT 50
                """,
                (since_ts,),
            ).fetchall()
            for a in alert_rows:
                items.append({
                    "id": f"alert-{a['id']}",
                    "type": "alert",
                    "ts": a["ts"],
                    "title": f"Alert: {a['text'][:80]}",
                    "detail": a["text"],
                    "ticker": None,
                    "ref": None,
                    "severity": "attention",
                })

            # 7. Halt / Resume
            halt_rows = conn.execute(
                """
                SELECT id, payload, ts FROM events
                WHERE type = 'halt.changed' AND ts >= ?
                ORDER BY id DESC LIMIT 50
                """,
                (since_ts,),
            ).fetchall()
            for h in halt_rows:
                payload = json.loads(h["payload"]) if h["payload"] else {}
                status = payload.get("status")
                if status == "halted":
                    items.append({
                        "id": f"halt-{h['id']}",
                        "type": "halt",
                        "ts": h["ts"],
                        "title": "Trading Halt activated",
                        "detail": payload.get("reason"),
                        "ticker": None,
                        "ref": None,
                        "severity": "critical",
                    })
                elif status == "resumed":
                    items.append({
                        "id": f"resume-{h['id']}",
                        "type": "resume",
                        "ts": h["ts"],
                        "title": "Trading resumed",
                        "detail": payload.get("reason"),
                        "ticker": None,
                        "ref": None,
                        "severity": "info",
                    })

            # 8. Dossiers
            dos_rows = conn.execute(
                """
                SELECT ticker, version, ts, author FROM dossier_versions
                WHERE ts >= ?
                ORDER BY ts DESC LIMIT 50
                """,
                (since_ts,),
            ).fetchall()
            for d in dos_rows:
                items.append({
                    "id": f"dossier-{d['ticker']}-{d['version']}",
                    "type": "dossier",
                    "ts": d["ts"],
                    "title": f"Dossier {d['ticker']} updated (v{d['version']})",
                    "detail": f"Updated by {d['author']}",
                    "ticker": d["ticker"],
                    "ref": {"type": "ticker", "id": d["ticker"]},
                    "severity": "info",
                })

            # 9. Agent errors
            err_rows = conn.execute(
                """
                SELECT id, text, ts FROM inbox
                WHERE kind = 'error' AND ts >= ?
                ORDER BY id DESC LIMIT 50
                """,
                (since_ts,),
            ).fetchall()
            for er in err_rows:
                items.append({
                    "id": f"agent-error-{er['id']}",
                    "type": "agent_error",
                    "ts": er["ts"],
                    "title": f"Error: {er['text'][:80]}",
                    "detail": er["text"],
                    "ticker": None,
                    "ref": None,
                    "severity": "critical",
                })

            # 10. Risk limits
            lim_rows = conn.execute(
                """
                SELECT version, ts, actor, reason FROM risk_limits_versions
                WHERE ts >= ?
                ORDER BY version DESC LIMIT 50
                """,
                (since_ts,),
            ).fetchall()
            for lr in lim_rows:
                items.append({
                    "id": f"risk-limits-{lr['version']}",
                    "type": "risk_limits",
                    "ts": lr["ts"],
                    "title": f"Risk limits v{lr['version']} modified by {lr['actor']}",
                    "detail": lr["reason"],
                    "ticker": None,
                    "ref": {"type": "risk_limits", "id": lr["version"]},
                    "severity": "attention",
                })

            # Counts
            counts = {
                "trades": len(trade_rows),
                "orders_pending": len(ord_rows),
                "proposals_pending": len(prop_pending),
                "proposals_decided": len(prop_decided),
                "alerts": len(alert_rows),
                "agent_errors": len(err_rows),
            }

            # Sort all items by ts DESC and cap at 50
            items.sort(key=lambda x: str(x.get("ts", "")), reverse=True)
            capped_items = items[:50]

            # Summary text from cache or Bridge
            summary_text = None
            summary_ts = None
            cached_sum_row = conn.execute(
                "SELECT value, updated_ts FROM briefing_state WHERE key = ?",
                (f"summary:{since_ts}",),
            ).fetchone()
            if cached_sum_row:
                summary_text = str(cached_sum_row["value"])
                summary_ts = str(cached_sum_row["updated_ts"])
            elif write_summary and getattr(self._runtime, "bridge_runner", None):
                res = self._runtime.bridge_runner.generate_briefing_summary(
                    since=since_ts, items=capped_items, portfolio=portfolio_data
                )
                if res:
                    summary_text, summary_ts = res

            return {
                "since": since_ts,
                "generated_ts": now_iso,
                "summary_text": summary_text,
                "summary_ts": summary_ts,
                "portfolio": portfolio_data,
                "counts": counts,
                "items": capped_items,
            }
        finally:
            if self.db_path != ":memory:":
                conn.close()
