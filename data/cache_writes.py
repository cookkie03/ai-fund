"""Writing fetched data into the per-kind cache tables and flagging rows stale."""

from __future__ import annotations

import json
import sqlite3
from datetime import date, datetime
from typing import Any

from data.economic_calendar import DATES_ONLY_SOURCES, release_day
from data.vendor_backoff import parse_optional_ts


def ensure_schema_compatibility(conn: sqlite3.Connection) -> list[str]:
    """Check OfficeDB schema and dynamically add any missing columns.

    Returns a list of schema mismatch messages describing added columns.
    """
    mismatches: list[str] = []

    # 1. prices_ohlcv: check for stale column
    ohlcv_cols = {row[1] for row in conn.execute("PRAGMA table_info(prices_ohlcv)").fetchall()}
    if "stale" not in ohlcv_cols:
        conn.execute("ALTER TABLE prices_ohlcv ADD COLUMN stale INTEGER NOT NULL DEFAULT 0")
        mismatches.append("prices_ohlcv: added missing 'stale' column")

    # 2. securities: check for source, fetched_at, stale
    sec_cols = {row[1] for row in conn.execute("PRAGMA table_info(securities)").fetchall()}
    if "source" not in sec_cols:
        conn.execute("ALTER TABLE securities ADD COLUMN source TEXT NOT NULL DEFAULT ''")
        mismatches.append("securities: added missing 'source' column")
    if "fetched_at" not in sec_cols:
        conn.execute("ALTER TABLE securities ADD COLUMN fetched_at TEXT NOT NULL DEFAULT ''")
        mismatches.append("securities: added missing 'fetched_at' column")
    if "stale" not in sec_cols:
        conn.execute("ALTER TABLE securities ADD COLUMN stale INTEGER NOT NULL DEFAULT 0")
        mismatches.append("securities: added missing 'stale' column")

    return mismatches


def _release_of(title: str, country: str | None, ts: str) -> tuple[str, str, date] | None:
    """The release a stored event is about, or None."""
    when = parse_optional_ts(ts)
    return release_day(title, country, when.date()) if when else None


def price_row(bar: Any, symbol: str, interval: str) -> dict[str, Any]:
    """One vendor bar (dict or ``PriceBar``) as a ``prices_ohlcv`` row; a missing price is an error."""
    data = bar if isinstance(bar, dict) else vars(bar)
    ts = data.get("timestamp") or data.get("ts") or data.get("date")
    if ts is None:
        raise ValueError(f"{symbol}: bar without a timestamp")
    if isinstance(ts, datetime):
        ts = ts.isoformat().replace("+00:00", "Z")

    def number(name: str) -> float:
        return float(data[name] if name in data else data[name[0]])

    return {
        "symbol": data.get("symbol") or symbol,
        "ts": str(ts),
        "interval": data.get("interval") or interval,
        "o": number("open"),
        "h": number("high"),
        "l": number("low"),
        "c": number("close"),
        "v": number("volume"),
        "source": data.get("source") or "provider",
    }


class CacheWritesMixin:
    """Writing fetched data into the per-kind cache tables and flagging rows stale."""

    def _mark_stale(self, kind: str, key: str | None, interval: str | None = None) -> None:
        where_sql, params = self._where(kind, key, interval)
        self.db.connection.execute(f"UPDATE {kind} SET stale = 1 {where_sql}", params)

    def _delete_prices(self, symbol: str, interval: str) -> None:
        self.db.connection.execute(
            "DELETE FROM prices_ohlcv WHERE symbol = ? AND interval = ?", (symbol, interval)
        )

    def _store_prices(self, rows: list[dict[str, Any]]) -> None:
        """Insert the bars, updating the ones already stored (key: symbol, time, interval)."""
        now_iso = self._now_iso()
        conn = self.db.connection
        conn.execute(
            "UPDATE prices_ohlcv SET stale = 0 WHERE symbol = ? AND interval = ?",
            (rows[0]["symbol"], rows[0]["interval"]),
        )
        conn.executemany(
            """
            INSERT INTO prices_ohlcv (
                symbol, ts, interval, o, h, l, c, v, source, fetched_at, stale
            ) VALUES (:symbol, :ts, :interval, :o, :h, :l, :c, :v, :source, :fetched_at, 0)
            ON CONFLICT(symbol, ts, interval) DO UPDATE SET
                o = excluded.o,
                h = excluded.h,
                l = excluded.l,
                c = excluded.c,
                v = excluded.v,
                source = excluded.source,
                fetched_at = excluded.fetched_at,
                stale = 0
            """,
            [{**row, "fetched_at": now_iso} for row in rows],
        )

    def _store_calendar_event(self, item: dict[str, Any], now_iso: str) -> None:
        """Copy a vendor event to ``calendar_events``, read by the cockpit calendar and the agents' calendar tools."""
        if "title" not in item:
            return
        importance = str(item.get("importance")).lower()
        self.db.insert_calendar_event(
            kind=item["kind"],
            ts=str(item["ts"]),
            title=item["title"],
            country=item.get("country"),
            ticker=item.get("ticker") or "",  # not NULL: SQLite never sees two NULLs as the same event
            importance=importance if importance in ("low", "medium", "high") else None,
            actual=item.get("actual"),
            forecast=item.get("forecast"),
            previous=item.get("previous"),
            source=item["source"],
            fetched_at=now_iso,
        )

    def _drop_moved_earnings(self, symbol: str, dates: list[str], today: str) -> None:
        """Forget upcoming report dates the vendor no longer gives: the company moved them.

        Only when the answer names an upcoming date: no answer at all never erases the date we know.
        """
        if not any(day >= today for day in dates):
            return
        marks = ",".join("?" * len(dates))
        conn = self.db.connection
        conn.execute(
            f"DELETE FROM earnings WHERE symbol = ? AND date >= ? AND date NOT IN ({marks})", (symbol, today, *dates)
        )
        conn.execute(
            "DELETE FROM calendar_events WHERE kind = 'earnings' AND ticker = ? "
            f"AND SUBSTR(ts, 1, 10) >= ? AND SUBSTR(ts, 1, 10) NOT IN ({marks})",
            (symbol.upper(), today, *dates),
        )

    def _drop_replaced_releases(self, items: list[dict[str, Any]], now_iso: str) -> None:
        """Forget upcoming official dates that this answer replaces.

        Either the same source moved the release to another day, or another vendor now describes it in full.
        """
        titles = {(item.get("source"), item["title"]) for item in items}
        described = {
            _release_of(item["title"], item.get("country"), str(item["ts"]))
            for item in items if item.get("source") not in DATES_ONLY_SOURCES
        } - {None}
        conn = self.db.connection
        marks = ",".join("?" * len(DATES_ONLY_SOURCES))
        rows = conn.execute(
            "SELECT id, title, country, ts, source FROM calendar_events "
            f"WHERE kind = 'macro' AND ts >= ? AND source IN ({marks})", (now_iso, *DATES_ONLY_SOURCES),
        ).fetchall()
        for row in rows:
            described_now = _release_of(row["title"], row["country"], row["ts"]) in described
            if described_now or (row["source"], row["title"]) in titles:
                conn.execute("DELETE FROM calendar_events WHERE id = ?", (row["id"],))
                conn.execute(
                    "DELETE FROM econ_calendar WHERE event_name = ? AND event_ts = ? AND source = ?",
                    (row["title"], row["ts"], row["source"]),
                )

    def _upsert(self, kind: str, key: str | None, raw_data: Any) -> None:
        """Store one vendor answer; rows already in the DB are updated, not duplicated."""
        now_iso = self._now_iso()
        conn = self.db.connection
        where_sql, params = self._where(kind, key)
        conn.execute(f"UPDATE {kind} SET stale = 0 {where_sql}", params)

        if kind in ("fundamentals", "ratios", "ratings"):
            symbol = key
            source = "provider"
            data_dict = raw_data
            if isinstance(raw_data, dict):
                source = raw_data.get("source", "provider")
                data_dict = raw_data.get("data", raw_data)

            data_json = json.dumps(data_dict, default=str)
            if kind == "fundamentals":
                # Statements change four times a year: the same answer is the same row, seen again now.
                last = conn.execute(
                    "SELECT id, source, data_json FROM fundamentals WHERE symbol = ? ORDER BY id DESC LIMIT 1", (symbol,)
                ).fetchone()
                if last and (last["source"], last["data_json"]) == (source, data_json):
                    conn.execute("UPDATE fundamentals SET fetched_at = ? WHERE id = ?", (now_iso, last["id"]))
                    return
            conn.execute(
                f"""
                INSERT INTO {kind} (symbol, source, fetched_at, stale, data_json)
                VALUES (?, ?, ?, 0, ?)
                ON CONFLICT(symbol, source, fetched_at) DO UPDATE SET
                    data_json = excluded.data_json,
                    stale = 0
                """,
                (symbol, source, now_iso, data_json),
            )

        elif kind == "earnings":
            items = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            for item in items:
                date_str = str(item.get("date") or item["ts"])[:10]
                source = item.get("source", "provider")
                data_json = json.dumps(item, default=str)
                conn.execute(
                    """
                    INSERT INTO earnings (symbol, date, source, fetched_at, stale, data_json)
                    VALUES (?, ?, ?, ?, 0, ?)
                    ON CONFLICT(symbol, date, source) DO UPDATE SET
                        fetched_at = excluded.fetched_at,
                        stale = 0,
                        data_json = excluded.data_json
                    """,
                    (key, date_str, source, now_iso, data_json),
                )
                self._store_calendar_event(item, now_iso)
            self._drop_moved_earnings(str(key), [str(i.get("date") or i["ts"])[:10] for i in items], now_iso[:10])

        elif kind == "insider":
            items = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            for item in items:
                tx_date = (
                    item.get("transaction_date", item.get("date", now_iso[:10]))
                    if isinstance(item, dict)
                    else now_iso[:10]
                )
                tx_date = str(tx_date)[:10]
                source = item.get("source", "provider") if isinstance(item, dict) else "provider"
                data_json = json.dumps(item, default=str, sort_keys=True)
                conn.execute(
                    """
                    INSERT INTO insider (
                        symbol, transaction_date, source, fetched_at, stale, data_json
                    ) VALUES (?, ?, ?, ?, 0, ?)
                    ON CONFLICT(symbol, transaction_date, source, data_json) DO UPDATE SET
                        fetched_at = excluded.fetched_at,
                        stale = 0
                    """,
                    (key, tx_date, source, now_iso, data_json),
                )

        elif kind == "news":
            items = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            for item in items:
                headline = getattr(item, "headline", None) or (
                    item.get("headline", "") if isinstance(item, dict) else str(item)
                )
                summary = getattr(item, "summary", None) or (
                    item.get("summary", "") if isinstance(item, dict) else ""
                )
                full_text = getattr(item, "full_text", None) or (
                    item.get("full_text", "") if isinstance(item, dict) else ""
                )
                pub_at = getattr(item, "published_at", None) or (
                    item.get("published_at", now_iso) if isinstance(item, dict) else now_iso
                )
                if isinstance(pub_at, datetime):
                    pub_at = pub_at.isoformat().replace("+00:00", "Z")
                source = getattr(item, "source", None) or (
                    item.get("source", "provider") if isinstance(item, dict) else "provider"
                )
                sym = getattr(item, "symbol", None) or (
                    item.get("symbol", key) if isinstance(item, dict) else key
                )
                url = getattr(item, "url", None) or (item.get("url") if isinstance(item, dict) else None)
                if url:
                    # Same path as the ingestion job: one row per article URL.
                    symbols = getattr(item, "symbols", None) or (
                        item.get("symbols") if isinstance(item, dict) else None
                    )
                    self.db.insert_news(
                        headline=headline,
                        summary=summary or None,
                        full_text=full_text or None,
                        url=url,
                        source_id=None,
                        source=source,
                        provider="cache",
                        published_ts=str(pub_at),
                        tickers=sorted({str(s) for s in [*(symbols or ()), key] if s}),
                        fetched_ts=now_iso,
                    )
                    continue
                conn.execute(
                    """
                    INSERT INTO news (
                        symbol, headline, summary, full_text,
                        published_at, source, fetched_at, stale
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
                    ON CONFLICT(symbol, published_at, headline) DO UPDATE SET
                        summary = excluded.summary,
                        full_text = excluded.full_text,
                        source = excluded.source,
                        fetched_at = excluded.fetched_at,
                        stale = 0
                    """,
                    (sym, headline, summary, full_text, str(pub_at), source, now_iso),
                )

        elif kind == "macro_series":
            series_id = key
            items = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            if key is None:
                # The basket goes on when one vendor is down (e.g. FX): the series that did not answer are old.
                answered = {item["series_id"] for item in items}
                for (stored,) in conn.execute("SELECT DISTINCT series_id FROM macro_series").fetchall():
                    if stored not in answered:
                        conn.execute("UPDATE macro_series SET stale = 1 WHERE series_id = ?", (stored,))
            for item in items:
                sid = (
                    item.get("series_id", series_id) if isinstance(item, dict) else series_id
                )
                ts_val = (
                    item.get("ts", item.get("date", now_iso[:10]))
                    if isinstance(item, dict)
                    else now_iso[:10]
                )
                if isinstance(ts_val, datetime):
                    ts_val = ts_val.isoformat().replace("+00:00", "Z")
                val = float(
                    item.get("value", item.get("val", 0.0))
                    if isinstance(item, dict)
                    else float(item)
                )
                source = item.get("source", "provider") if isinstance(item, dict) else "provider"
                conn.execute(
                    """
                    INSERT INTO macro_series (series_id, ts, value, source, fetched_at, stale)
                    VALUES (?, ?, ?, ?, ?, 0)
                    ON CONFLICT(series_id, ts) DO UPDATE SET
                        value = excluded.value,
                        source = excluded.source,
                        fetched_at = excluded.fetched_at,
                        stale = 0
                    """,
                    (sid, str(ts_val), val, source, now_iso),
                )

        elif kind == "econ_calendar":
            items = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            self._drop_replaced_releases(items, now_iso)  # what is still valid is stored again below
            for item in items:
                name = item["title"]
                ts = item["ts"]
                # The country is part of the identity: "GDP" can come out in two countries at once.
                event_id = f"{name}_{item.get('country') or ''}_{ts}"
                impact = item.get("importance")  # None when the vendor does not rate its events
                source = item.get("source", "provider")
                data_json = json.dumps(item, default=str)
                conn.execute(
                    """
                    INSERT INTO econ_calendar (
                        event_id, event_name, event_ts, impact, source, fetched_at, stale, data_json
                    ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
                    ON CONFLICT(event_id, source) DO UPDATE SET
                        event_name = excluded.event_name,
                        event_ts = excluded.event_ts,
                        impact = excluded.impact,
                        fetched_at = excluded.fetched_at,
                        stale = 0,
                        data_json = excluded.data_json
                    """,
                    (event_id, name, str(ts), impact, source, now_iso, data_json),
                )
                self._store_calendar_event(item, now_iso)

        elif kind == "sector_performance":
            items = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            for item in items:
                sector = (
                    item.get("sector", key or "All")
                    if isinstance(item, dict)
                    else (key or "All")
                )
                ts = item.get("ts", now_iso[:10]) if isinstance(item, dict) else now_iso[:10]
                source = item.get("source", "provider") if isinstance(item, dict) else "provider"
                perf_json = json.dumps(item.get("perf", item), default=str)
                conn.execute(
                    """
                    INSERT INTO sector_performance (
                        sector, ts, perf_json, source, fetched_at, stale
                    ) VALUES (?, ?, ?, ?, ?, 0)
                    ON CONFLICT(sector, ts, source) DO UPDATE SET
                        perf_json = excluded.perf_json,
                        fetched_at = excluded.fetched_at,
                        stale = 0
                    """,
                    (sector, str(ts), perf_json, source, now_iso),
                )

        elif kind == "securities":
            item = raw_data if isinstance(raw_data, dict) else {}
            sym = key or item.get("symbol", "")
            name = item.get("name", sym)
            sector = item.get("sector", "")
            industry = item.get("industry", "")
            source = item.get("source", "provider")
            conn.execute(
                """
                INSERT INTO securities (symbol, name, sector, industry, source, fetched_at, stale)
                VALUES (?, ?, ?, ?, ?, ?, 0)
                ON CONFLICT(symbol) DO UPDATE SET
                    name = excluded.name,
                    sector = excluded.sector,
                    industry = excluded.industry,
                    source = excluded.source,
                    fetched_at = excluded.fetched_at,
                    stale = 0
                """,
                (sym, name, sector, industry, source, now_iso),
            )
