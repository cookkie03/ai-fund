"""Ticker state, dossiers and proposals, watchlist and chart annotations."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from runtime.reads.dtos import (
    WatchlistItemDTO,
)
from storage.office_db import parse_state_json

if TYPE_CHECKING:
    pass


class TickerReads:
    """Ticker state, dossiers and proposals, watchlist and chart annotations."""

    def ticker_state(self, ticker: str) -> dict[str, Any] | None:
        conn = self._get_connection()
        try:
            row = conn.execute(
                "SELECT state_json FROM ticker_state WHERE ticker = ?", (ticker.upper().strip(),)
            ).fetchone()
            if not row or not row["state_json"]:
                return None
            return parse_state_json(row)
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def dossier_history(self, ticker: str, limit: int = 50) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            rows = conn.execute(
                "SELECT version, ts, author, sections_json FROM dossier_versions "
                "WHERE ticker = ? ORDER BY version DESC LIMIT ?",
                (ticker.upper().strip(), max(1, min(limit, 500))),
            ).fetchall()
            return [{"version": row["version"], "ts": row["ts"], "author": row["author"],
                     "sections_changed": json.loads(row["sections_json"])} for row in rows]
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def dossier_version(self, ticker: str, version: int) -> dict[str, Any] | None:
        conn = self._get_connection()
        try:
            row = conn.execute(
                "SELECT document_json FROM dossier_versions WHERE ticker = ? AND version = ?",
                (ticker.upper().strip(), version),
            ).fetchone()
            return json.loads(row["document_json"]) if row else None
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def proposals(self, status: str | None = None, ticker: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            clauses, params = [], []
            if status:
                clauses.append("status = ?")
                params.append(status)
            if ticker:
                clauses.append("ticker = ?")
                params.append(ticker.upper().strip())
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            params.append(max(1, min(limit, 500)))
            rows = conn.execute(f"SELECT * FROM proposals {where} ORDER BY id DESC LIMIT ?", params).fetchall()
            result = [dict(row) for row in rows]
            for row in result:
                if row["status"] == "processing":
                    row["status"] = "accepted"
            return result
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def dossier(self, ticker: str) -> dict[str, Any] | None:
        ticker = ticker.upper().strip()
        conn = self._get_connection()
        try:
            row = conn.execute(
                "SELECT document_json FROM dossier_versions WHERE ticker = ? "
                "ORDER BY version DESC LIMIT 1", (ticker,),
            ).fetchone()
            if row is None:
                return None
            document = json.loads(row["document_json"])
            from datetime import UTC, datetime

            thresholds = (self._runtime.office.settings.dossier_stale_days
                          if self._runtime else {"default": 30})
            now = self._runtime.office.get_now() if self._runtime else datetime.now(UTC)
            for item in document.get("desks", []):
                if item.get("status") != "active":
                    continue
                try:
                    reference = datetime.fromisoformat(item["reference_date"].replace("Z", "+00:00"))
                    if reference.tzinfo is None:
                        reference = reference.replace(tzinfo=UTC)
                    threshold = thresholds.get(item.get("section"), thresholds.get("default", 30))
                    if (now - reference).total_seconds() > threshold * 86400:
                        item["status"] = "stale"
                except (KeyError, ValueError, TypeError):
                    item["status"] = "stale"
            security = conn.execute(
                "SELECT name, sector, industry FROM securities WHERE symbol = ?", (ticker,)
            ).fetchone()
            portfolio = self.portfolio()
            positions = portfolio.positions if portfolio else []
            position = next((p for p in positions if str(p.get("symbol", "")).upper() == ticker), None)
            equity = portfolio.equity if portfolio else 0
            cash = portfolio.cash if portfolio else None
            # Same price source as the Portfolio: latest snapshot, then the last daily close.
            from runtime import portfolio as portfolio_math

            price = portfolio_math.current_price(conn, ticker)
            identity = {"name": security["name"] if security else None,
                        "sector": security["sector"] if security else None,
                        "industry": security["industry"] if security else None,
                        "market_cap": None, "currency": None, "current_price": price,
                        "as_of": ((portfolio_math.latest_snapshot(conn) or {}).get("ts") if price is not None else None)}
            context = {"invested": bool(position), "qty": None, "position_weight": None,
                       "avg_entry_price": None, "unrealized_pnl": None, "sector_exposure": None,
                       "cash_fraction": cash / equity if cash is not None and equity else None}
            if position:
                market_value = position.get("market_value")
                context.update(qty=position.get("qty", position.get("quantity")),
                               position_weight=float(market_value) / equity if market_value is not None and equity else None,
                               avg_entry_price=position.get("avg_entry_price", position.get("average_entry_price")),
                               unrealized_pnl=position.get("unrealized_pl"))
            return {"ticker": ticker, "version": document["version"],
                    "updated_ts": document["updated_ts"], "updated_by": document["updated_by"],
                    "status": document.get("status", "idle"), "identity": identity, "portfolio": context,
                    "desks": document.get("desks", []), "thesis": document.get("thesis"),
                    "proposal": document.get("proposal"), "risk": document.get("risk"),
                    "decisions": document.get("decisions", []), "lessons": document.get("lessons", []),
                    "notes": document.get("notes", []), "stale_count": sum(
                        1 for item in document.get("desks", []) if item.get("status") == "stale")}
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def dossiers(self, limit: int = 50) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            rows = conn.execute(
                "SELECT ticker, MAX(version) FROM dossier_versions GROUP BY ticker "
                "ORDER BY MAX(ts) DESC LIMIT ?", (max(1, min(limit, 500)),)
            ).fetchall()
            tickers = [row["ticker"] for row in rows]
        finally:
            if self.db_path != ":memory:":
                conn.close()
        result = []
        for ticker in tickers:
            dossier = self.dossier(ticker)
            if dossier is None:
                continue
            thesis = dossier["thesis"] or {}
            proposal = dossier["proposal"] or {}
            result.append({"ticker": ticker, "status": dossier["status"],
                           "direction": thesis.get("direction"), "conviction": thesis.get("conviction"),
                           "proposal_status": proposal.get("status"), "updated_ts": dossier["updated_ts"],
                           "stale_count": dossier["stale_count"], "invested": dossier["portfolio"]["invested"]})
        return result

    def watchlist(self) -> list[WatchlistItemDTO]:
        conn = self._get_connection()
        try:
            rows = conn.execute("SELECT * FROM watchlist ORDER BY ticker ASC").fetchall()
            return [
                WatchlistItemDTO(
                    ticker=str(r["ticker"]),
                    added_ts=str(r["added_ts"]),
                    added_by=str(r["added_by"]),
                    note=r["note"],
                )
                for r in rows
            ]
        finally:
            if self.db_path != ":memory:":
                conn.close()

    def watchlist_activity(self, limit: int = 50) -> list[dict[str, Any]]:
        """Recent add/remove events with actor and the reason the change was made."""
        cap = max(1, min(int(limit), 200))
        conn = self._get_connection()
        try:
            rows = conn.execute(
                """
                SELECT id, ts, type, actor, subject, payload
                FROM events
                WHERE type IN ('watchlist.added', 'watchlist.removed', 'watchlist.changed')
                ORDER BY id DESC
                LIMIT ?
                """,
                (cap,),
            ).fetchall()
        finally:
            if self.db_path != ":memory:":
                conn.close()
        result: list[dict[str, Any]] = []
        for r in rows:
            try:
                payload = json.loads(r["payload"]) if r["payload"] else {}
            except (TypeError, ValueError):
                payload = {}
            reason = payload.get("reason") or payload.get("note")
            ticker = payload.get("ticker") or (
                r["subject"].split(":", 1)[1] if r["subject"] and ":" in r["subject"] else None
            )
            result.append(
                {
                    "id": r["id"],
                    "ts": r["ts"],
                    "action": payload.get("action")
                    or ("remove" if r["type"] == "watchlist.removed" else "add"),
                    "ticker": ticker,
                    "reason": reason,
                    "actor": r["actor"],
                }
            )
        return result

    def annotations(self, ticker: str, include_struck: bool = False) -> list[dict[str, Any]]:
        conn = self._get_connection()
        try:
            rows = conn.execute(
                "SELECT * FROM chart_annotations WHERE ticker = ? AND (? OR status = 'active') "
                "ORDER BY created_at, id",
                (ticker.strip().upper(), include_struck),
            )
            result = []
            for row in rows:
                item = dict(row)
                item["drawing"] = json.loads(item.pop("drawing_json"))
                result.append(item)
            return result
        finally:
            if self.db_path != ":memory:":
                conn.close()
