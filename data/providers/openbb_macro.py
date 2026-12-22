"""Market-wide OpenBB data: economic and earnings calendars, macro series, FX rates and sector performance."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Any

from data.providers.openbb_records import (
    as_utc,
    split_vendors,
    to_float,
)

from ..openbb_gateway import OpenBBGatewayError

logger = logging.getLogger(__name__)


class OpenBBMacroMixin:
    """Market-wide OpenBB data: economic and earnings calendars, macro series, FX rates and sector performance."""

    def get_econ_calendar(
        self,
        start: datetime | None = None,
        end: datetime | None = None,
        provider: str | None = None,
    ) -> tuple[Any, ...]:
        """Macroeconomic calendar through OpenBB.

        ``provider`` may list multiple vendors comma-separated (default
        ``nasdaq,fred``): results are merged and deduplicated. ``nasdaq`` is
        keyless; a vendor that fails (e.g. ``fred`` without a key) is skipped
        until at least one responds. Default window: today → +7 days
        (Nasdaq makes one request per day and blocks bursts).
        """
        vendors = split_vendors(self._resolve_provider(provider))
        start_d, end_d = self._window(start, end, back_days=0, ahead_days=7)
        items: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        errors: list[str] = []
        for vendor in vendors:
            try:
                records = self._gateway.run(
                    "economy.calendar", vendor,
                    start_date=start_d.isoformat(), end_date=end_d.isoformat(),
                )
            except OpenBBGatewayError as exc:
                errors.append(f"{vendor}: {exc}")
                continue
            for r in records:
                title = r.get("event") or r.get("title") or r.get("name")
                dt = r.get("date") or r.get("time") or r.get("timestamp")
                if not title or not dt:
                    continue
                ts = as_utc(dt).isoformat()
                key = (ts[:10], str(title).strip().lower())
                if key in seen:
                    continue
                seen.add(key)
                items.append({
                    "kind": "macro",
                    "ts": ts,
                    "title": str(title).strip(),
                    "country": r.get("country"),
                    "importance": r.get("importance"),
                    "actual": to_float(r.get("actual")),
                    "forecast": to_float(r.get("forecast", r.get("consensus"))),
                    "previous": to_float(r.get("previous")),
                    "source": f"openbb:{vendor}",
                })
        if errors and not items and len(errors) == len(vendors):
            raise RuntimeError("OpenBB econ calendar unavailable: " + "; ".join(errors))
        return tuple(items)

    def get_earnings_calendar(
        self,
        start: datetime | None = None,
        end: datetime | None = None,
        tickers: list[str] | None = None,
        provider: str | None = None,
    ) -> tuple[Any, ...]:
        """Earnings calendar through OpenBB.

        Default vendor ``nasdaq`` (keyless). The OpenBB command works for a
        date window (default today → +14 days): the ``tickers`` filter is
        applied here, not by the vendor.
        """
        provider = self._resolve_provider(provider)
        start_d, end_d = self._window(start, end, back_days=0, ahead_days=14)
        try:
            records = self._gateway.run(
                "equity.calendar.earnings", provider,
                start_date=start_d.isoformat(), end_date=end_d.isoformat(),
            )
        except OpenBBGatewayError as exc:
            raise RuntimeError(f"OpenBB earnings calendar unavailable: {exc}") from exc

        wanted = {t.upper() for t in tickers} if tickers else None
        items = []
        for r in records:
            symbol = r.get("symbol") or r.get("ticker")
            dt = r.get("report_date") or r.get("date") or r.get("time")
            if not symbol or not dt:
                continue
            symbol = str(symbol).upper()
            if wanted is not None and symbol not in wanted:
                continue
            items.append({
                "kind": "earnings",
                "ts": as_utc(dt).isoformat(),
                "title": f"Earnings: {symbol}",
                "ticker": symbol,
                "importance": "high",
                "actual": to_float(r.get("eps_actual")),
                "forecast": to_float(r.get("eps_consensus", r.get("eps_estimated"))),
                "reporting_time": r.get("reporting_time"),
                "source": f"openbb:{provider}",
            })
        return tuple(items)

    def _fred_available(self) -> bool:
        """True when the account holds an OpenBB FRED API key."""
        return bool(self._credentials.get("fred_api_key"))

    def _series_row(
        self,
        series_id: str,
        record: dict[str, Any],
        source: str,
        now_iso: str,
        field: str = "value",
        scale: float = 1.0,
    ) -> dict[str, Any] | None:
        """Build one macro_series row from an OpenBB record, NaN-safe."""
        val = to_float(record.get(field) if isinstance(record, dict) else getattr(record, field, None))
        if val is None:
            return None
        val = val * scale
        ts = record.get("date", now_iso[:10]) if isinstance(record, dict) else now_iso[:10]
        if isinstance(ts, datetime):
            ts = ts.isoformat().replace("+00:00", "Z")
        return {"series_id": series_id, "ts": str(ts), "value": val, "source": source}

    def _latest_value(self, items: list[dict[str, Any]], series_id: str) -> float | None:
        """Latest value for a series id among already-fetched basket items."""
        matches = [it for it in items if it["series_id"] == series_id]
        if not matches:
            return None
        return max(matches, key=lambda it: it["ts"])["value"]

    def get_macro_series(
        self,
        series_id: str | None = None,
        provider: str | None = None,
    ) -> list[dict[str, Any]]:
        """Macro basket keyed by our series ids.

        With a ``fred_api_key`` each series is read from FRED (``fred_series``).
        Otherwise keyless OECD / Federal Reserve / IMF fallbacks are used. The
        actual source is recorded in ``source`` (e.g. ``openbb:federal_reserve``).
        When ``series_id`` is given only that series is returned; without it the
        whole basket (plus the computed 10Y-2Y spread) is returned.
        """
        provider = provider or self._provider
        now_iso = self._clock().isoformat().replace("+00:00", "Z")
        fred_available = self._fred_available()

        start_date = (self._clock() - timedelta(days=self.MACRO_HISTORY_DAYS)).date().isoformat()
        memo: dict[tuple[str, str, str], list[dict[str, Any]]] = {}

        def run_keyless(route: str, prov: str, params: dict[str, Any]) -> list[dict[str, Any]]:
            key = (route, prov, repr(sorted(params.items())))
            if key not in memo:  # treasury_rates serves four series in one call
                memo[key] = self._gateway.run(route, prov, start_date=start_date, **params)
            return memo[key]

        def fetch_one(sid: str) -> list[dict[str, Any]]:
            spec = next((s for s in self.MACRO_BASKET if s[0] == sid), None)
            if spec is None:
                return []
            _, fred_series_id, keyless = spec
            rows: list[dict[str, Any]] = []
            errors: list[str] = []
            if fred_available and fred_series_id is not None:
                # fred_series answers {date, <SERIES_ID>: value}; the transform keeps
                # one unit per series (CPI as year-over-year percent, like OECD).
                params = dict(self.FRED_PARAMS.get(fred_series_id, {}))
                try:
                    records = self._gateway.run(
                        "economy.fred_series", "fred",
                        symbol=fred_series_id, start_date=start_date, **params,
                    )
                except OpenBBGatewayError as exc:
                    logger.warning(
                        "OpenBB vendor fred skipped for %s: %s", sid, " ".join(str(exc).split())
                    )
                    records = []
                for record in records:
                    row = self._series_row(sid, record, "openbb:fred", now_iso, fred_series_id)
                    if row is not None:
                        rows.append(row)
            if not rows:  # no key, or FRED did not answer: keyless sources
                for route, prov, params, field, scale in keyless:
                    try:
                        records = run_keyless(route, prov, params)
                    except OpenBBGatewayError as exc:
                        logger.warning("OpenBB vendor %s skipped for %s: %s", prov, sid, exc)
                        errors.append(f"{prov}: {exc}")
                        continue
                    for record in records:
                        row = self._series_row(sid, record, f"openbb:{prov}", now_iso, field, scale)
                        if row is not None:
                            rows.append(row)
                    break  # first keyless vendor that answers
            if errors and not rows:
                raise RuntimeError(f"OpenBB macro series {sid} unavailable: " + "; ".join(errors))
            return rows

        if series_id is not None:
            return fetch_one(series_id)

        items: list[dict[str, Any]] = []
        for sid, _, _ in self.MACRO_BASKET:
            try:
                items.extend(fetch_one(sid))
            except Exception:  # a single series must never break the basket
                logger.exception("Macro series %s unavailable", sid)
        if not items:
            raise RuntimeError("OpenBB macro series unavailable: no vendor answered")
        # Computed 10Y-2Y spread.
        try:
            d10 = self._latest_value(items, "DGS10")
            d2 = self._latest_value(items, "DGS2")
            if d10 is not None and d2 is not None:
                items.append(
                    {
                        "series_id": "T10Y2Y",
                        "ts": now_iso[:10],
                        "value": d10 - d2,
                        "source": "openbb:computed",
                    }
                )
        except Exception:
            logger.exception("10Y-2Y spread computation failed")
        # FX rates ride along with the basket: one market-level extraction.
        try:
            items.extend(self.get_fx_rates())
        except Exception:
            logger.exception("FX rates unavailable")
        return items

    def get_fx_rates(self) -> list[dict[str, Any]]:
        """FX rates via ``currency.price.historical`` from the ``data.vendor.fx`` vendor.

        Stored as macro series ids ``FX_EURUSD`` etc. (daily).
        """
        now_iso = self._clock().isoformat().replace("+00:00", "Z")
        end = self._clock()
        start = end - timedelta(days=3)
        rows: list[dict[str, Any]] = []
        for symbol, series_id in self.MACRO_FX:
            try:
                records = self._gateway.run(
                    "currency.price.historical",
                    self._fx_provider,
                    symbol=symbol,
                    start_date=start.date().isoformat(),
                    end_date=end.date().isoformat(),
                )
            except OpenBBGatewayError as exc:
                logger.warning("OpenBB vendor %s skipped for FX %s: %s", self._fx_provider, symbol, exc)
                continue
            if not records:
                continue
            latest = records[-1]
            val = to_float(latest.get("close") if isinstance(latest, dict) else getattr(latest, "close", None))
            if val is None:
                continue
            ts = latest.get("date", now_iso[:10]) if isinstance(latest, dict) else now_iso[:10]
            if isinstance(ts, datetime):
                ts = ts.isoformat().replace("+00:00", "Z")
            rows.append({"series_id": series_id, "ts": str(ts), "value": val, "source": f"openbb:{self._fx_provider}"})
        return rows

    def get_sector_performance(self) -> list[dict[str, Any]]:
        """SPDR sector ETF daily returns 1d/1w/1m/3m from yfinance prices.

        Stored in ``sector_performance`` as ``perf_json`` per sector.
        """
        etfs = [
            ("XLK", "Technology"), ("XLF", "Financial"), ("XLE", "Energy"),
            ("XLV", "Health Care"), ("XLY", "Consumer Discretionary"),
            ("XLP", "Consumer Staples"), ("XLI", "Industrial"), ("XLB", "Materials"),
            ("XLU", "Utilities"), ("XLRE", "Real Estate"), ("XLC", "Communication Services"),
        ]
        now_iso = self._clock().isoformat().replace("+00:00", "Z")
        end = self._clock()
        start = end - timedelta(days=95)
        rows: list[dict[str, Any]] = []
        errors: list[str] = []
        for symbol, sector in etfs:
            try:
                records = self._gateway.run(
                    "equity.price.historical",
                    "yfinance",
                    symbol=symbol,
                    start_date=start.date().isoformat(),
                    end_date=end.date().isoformat(),
                    interval="1d",
                )
            except OpenBBGatewayError as exc:
                logger.warning("OpenBB vendor yfinance skipped for sector %s: %s", sector, exc)
                errors.append(f"{sector}: {exc}")
                continue
            if len(records) < 2:
                continue
            closes = []
            for r in records:
                if not isinstance(r, dict):
                    continue
                val = to_float(r.get("close"))
                ts = r.get("date", now_iso[:10])
                if isinstance(ts, datetime):
                    ts = ts.isoformat().replace("+00:00", "Z")
                if val is not None:
                    closes.append((str(ts), val))
            if len(closes) < 2:
                continue
            closes.sort(key=lambda x: x[0])
            last = closes[-1][1]
            perf = {"1d": None, "1w": None, "1m": None, "3m": None}
            for label, days in (("1d", 1), ("1w", 5), ("1m", 21), ("3m", 63)):
                for i in range(len(closes) - 1, -1, -1):
                    if closes[i][0] <= closes[-1][0]:  # always true; find older by days
                        pass
                # simpler: compare last close with the close ~days ago
                target_idx = len(closes) - 1 - days
                if target_idx >= 0 and closes[target_idx][1] not in (None, 0):
                    prev = closes[target_idx][1]
                    perf[label] = round((last - prev) / prev * 100.0, 4)
            rows.append(
                {
                    "sector": sector,
                    "ts": now_iso[:10],
                    "perf": perf,
                    "source": "openbb:yfinance",
                }
            )
        if errors and not rows:
            raise RuntimeError(f"OpenBB sector performance unavailable: {errors[0]}")
        return rows
