"""Writing fetched data into the per-kind cache tables and flagging rows stale."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any


class CacheWritesMixin:
    """Writing fetched data into the per-kind cache tables and flagging rows stale."""

    def _mark_stale(self, kind: str, key: str | None) -> None:
        conn = self.db.connection
        key_col = self._key_column(kind)
        if key is not None and key_col is not None:
            conn.execute(f"UPDATE {kind} SET stale = 1 WHERE {key_col} = ?", (key,))
        else:
            conn.execute(f"UPDATE {kind} SET stale = 1")

    def _upsert(self, kind: str, key: str | None, raw_data: Any, **kwargs: Any) -> None:
        now_iso = self._now_iso()
        conn = self.db.connection
        key_col = self._key_column(kind)
        if key is not None and key_col is not None:
            conn.execute(f"UPDATE {kind} SET stale = 0 WHERE {key_col} = ?", (key,))

        if kind == "prices_ohlcv":
            bars = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            for bar in bars:
                symbol = getattr(bar, "symbol", None) or (
                    bar.get("symbol") if isinstance(bar, dict) else key
                )
                ts_val = getattr(bar, "timestamp", None) or (
                    bar.get("timestamp") or bar.get("ts") or bar.get("date")
                    if isinstance(bar, dict)
                    else None
                )
                if isinstance(ts_val, datetime):
                    ts = ts_val.isoformat().replace("+00:00", "Z")
                else:
                    ts = str(ts_val)

                interval = getattr(bar, "interval", None) or (
                    bar.get("interval") if isinstance(bar, dict) else kwargs.get("interval", "1d")
                )
                o = float(
                    getattr(bar, "open", None)
                    if hasattr(bar, "open")
                    else (bar.get("open", bar.get("o", 0.0)) if isinstance(bar, dict) else 0.0)
                )
                h = float(
                    getattr(bar, "high", None)
                    if hasattr(bar, "high")
                    else (bar.get("high", bar.get("h", 0.0)) if isinstance(bar, dict) else 0.0)
                )
                low_val = float(
                    getattr(bar, "low", None)
                    if hasattr(bar, "low")
                    else (bar.get("low", bar.get("l", 0.0)) if isinstance(bar, dict) else 0.0)
                )
                c = float(
                    getattr(bar, "close", None)
                    if hasattr(bar, "close")
                    else (bar.get("close", bar.get("c", 0.0)) if isinstance(bar, dict) else 0.0)
                )
                v = float(
                    getattr(bar, "volume", None)
                    if hasattr(bar, "volume")
                    else (bar.get("volume", bar.get("v", 0.0)) if isinstance(bar, dict) else 0.0)
                )
                source = getattr(bar, "source", None) or (
                    bar.get("source") if isinstance(bar, dict) else "provider"
                )

                conn.execute(
                    """
                    INSERT INTO prices_ohlcv (
                        symbol, ts, interval, o, h, l, c, v, source, fetched_at, stale
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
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
                    (symbol, ts, interval, o, h, low_val, c, v, source, now_iso),
                )

        elif kind in ("fundamentals", "ratios", "ratings"):
            symbol = key
            source = "provider"
            data_dict = raw_data
            if isinstance(raw_data, dict):
                source = raw_data.get("source", "provider")
                data_dict = raw_data.get("data", raw_data)
            elif isinstance(raw_data, (list, tuple)):
                data_dict = {}
                for obs in raw_data:
                    metric = getattr(obs, "metric", None) or (
                        obs.get("metric") if isinstance(obs, dict) else str(obs)
                    )
                    val = getattr(obs, "value", None) or (
                        obs.get("value") if isinstance(obs, dict) else None
                    )
                    source = getattr(obs, "source", source) or (
                        obs.get("source", source) if isinstance(obs, dict) else source
                    )
                    data_dict[str(metric)] = str(val) if val is not None else ""

            data_json = json.dumps(data_dict, default=str)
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
                date_str = (
                    item.get("date", now_iso[:10])
                    if isinstance(item, dict)
                    else now_iso[:10]
                )
                source = item.get("source", "provider") if isinstance(item, dict) else "provider"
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

        elif kind == "insider":
            items = raw_data if isinstance(raw_data, (list, tuple)) else [raw_data]
            for item in items:
                tx_date = (
                    item.get("transaction_date", item.get("date", now_iso[:10]))
                    if isinstance(item, dict)
                    else now_iso[:10]
                )
                source = item.get("source", "provider") if isinstance(item, dict) else "provider"
                data_json = json.dumps(item, default=str)
                conn.execute(
                    """
                    INSERT INTO insider (
                        symbol, transaction_date, source, fetched_at, stale, data_json
                    ) VALUES (?, ?, ?, ?, 0, ?)
                    ON CONFLICT(symbol, transaction_date, source, fetched_at) DO UPDATE SET
                        data_json = excluded.data_json,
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
            for item in items:
                name = (
                    item.get("event_name", item.get("name", "Event"))
                    if isinstance(item, dict)
                    else str(item)
                )
                ts = (
                    item.get("event_ts", item.get("ts", now_iso))
                    if isinstance(item, dict)
                    else now_iso
                )
                event_id = (
                    item.get("event_id", item.get("id", f"{name}_{ts}"))
                    if isinstance(item, dict)
                    else f"{name}_{ts}"
                )
                impact = item.get("impact", "medium") if isinstance(item, dict) else "medium"
                source = item.get("source", "provider") if isinstance(item, dict) else "provider"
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
