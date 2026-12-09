"""OpenBB adapter to the internal market data contract.

OpenBB is the sole data layer for all the vendors it covers (yfinance
included): no duplicate direct adapter is allowed. This provider delegates
every call to :class:`data.openbb_gateway.OpenBBGateway` and leaves it to the
gateway to validate routes and providers, apply credentials, and normalize
dates in UTC.

No OpenBB type or namespace crosses this module outside the gateway.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any

from ..models import FundamentalObservation, PriceBar
from ..openbb_gateway import OpenBBGateway, OpenBBGatewayError
from ..symbols import SymbolResolver

logger = logging.getLogger(__name__)

# Canonical agent intervals -> OpenBB/vendor spellings. Values not present
# pass through unchanged (e.g. 1m, 5m, 15m, 1h, 1d). The returned PriceBar
# keeps the canonical interval.
_OHLCV_INTERVAL_TO_VENDOR: dict[str, str] = {"1w": "1W"}


class OpenBBProvider:
    """Normalizes OpenBB data into the internal contract.

    The vendor (OpenBB sub-producer) is passed for each data type instead of
    being hardcoded: ``yfinance`` is the default keyless vendor for prices
    and fundamentals, while calendars use the configured vendor.
    """

    def __init__(
        self,
        client: Any | None = None,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        provider: str = "yfinance",
        credentials: Mapping[str, str] | None = None,
        symbol_resolver: SymbolResolver | None = None,
    ) -> None:
        self._client = client if client is not None else _load_openbb_client()
        self._clock = clock
        # ``credentials``: OpenBB keys of the account, applied on every call.
        self._gateway = OpenBBGateway(self._client, credentials=credentials)
        self._credentials = dict(credentials) if credentials is not None else {}
        # OpenBB vendor used by default when the method receives no explicit
        # one (it is the value configured in the office settings).
        self._provider = provider
        # Symbol resolver: discovers per-vendor spellings, remembers what works.
        # Defaults to an in-memory resolver so existing constructors/tests keep working.
        self._symbol_resolver = symbol_resolver or SymbolResolver(conn=None, clock=clock)

    def _resolve_provider(self, provider: str | None) -> str:
        return provider or self._provider

    def _run_symbol(
        self,
        route: str,
        provider: str,
        symbol: str,
        **params: Any,
    ) -> list[dict[str, Any]]:
        """Try resolver spellings in order; return records of the first working spelling.

        A spelling ``works`` when the gateway call does not raise and returns at
        least one record.  The working spelling is remembered via the symbol
        resolver so subsequent calls for the same (vendor, canonical symbol) go
        straight to it.  Every dict record's ``symbol`` field is overwritten with
        the canonical symbol before returning, so data is always stored under the
        canonical symbol.

        If no spelling works, the 24h failure backoff is recorded and the last
        gateway error is re-raised (or ``[]`` when no error occurred).
        """
        canonical = symbol.strip().upper()
        spellings = self._symbol_resolver.resolve(provider, canonical)
        last_error: OpenBBGatewayError | None = None
        for spelling in spellings:
            try:
                records = self._gateway.run(route, provider, symbol=spelling, **params)
            except OpenBBGatewayError as exc:
                last_error = exc
                continue
            if records:
                if spelling != canonical:
                    self._symbol_resolver.remember(provider, canonical, spelling)
                for row in records:
                    if isinstance(row, dict):
                        row["symbol"] = canonical
                return records
            # No records and no error: keep trying the remaining variants.
        # No spelling worked. Record the 24h backoff only after a real scan of
        # several spellings: a canonical-only call (no separator, or inside an
        # active backoff) must not push the next scan further away.
        if len(spellings) > 1:
            self._symbol_resolver.forget_failure(provider, canonical)
        if last_error is not None:
            raise last_error
        return []

    def get_ohlcv_history(
        self,
        symbol: str,
        start: datetime,
        end: datetime,
        interval: str = "1d",
        provider: str | None = None,
    ) -> tuple[PriceBar, ...]:
        """OHLCV history of a symbol through OpenBB.

        ``provider`` is the OpenBB sub-provider; if omitted the vendor
        configured on the instance is used (default ``yfinance``, keyless).
        """
        provider = self._resolve_provider(provider)
        symbol = symbol.strip().upper()
        if not symbol:
            raise ValueError("symbol must not be blank")
        _require_aware_utc(start, "start")
        _require_aware_utc(end, "end")
        if start >= end:
            raise ValueError("start must be earlier than end")

        try:
            # Translate the canonical agent interval to the vendor spelling
            # (e.g. "1w" -> "1W") just before the OpenBB call. Other canonical
            # values pass through unchanged; the returned PriceBar keeps the
            # canonical interval.
            vendor_interval = _OHLCV_INTERVAL_TO_VENDOR.get(interval, interval)
            records = self._run_symbol(
                "equity.price.historical",
                provider,
                symbol=symbol,
                start_date=start.date().isoformat(),
                end_date=end.date().isoformat(),
                interval=vendor_interval,
            )
        except OpenBBGatewayError as exc:
            raise RuntimeError(f"OpenBB OHLCV unavailable: {exc}") from exc

        collected_at = self._clock()
        _require_aware_utc(collected_at, "clock result")
        return tuple(
            PriceBar(
                symbol=symbol,
                interval=interval,
                timestamp=_as_utc(row.get("date")),
                open=Decimal(str(row["open"])),
                high=Decimal(str(row["high"])),
                low=Decimal(str(row["low"])),
                close=Decimal(str(row["close"])),
                volume=Decimal(str(row["volume"])),
                source=f"openbb:{provider}",
                collected_at=collected_at,
                reference_date=_as_utc(row.get("date")),
            )
            for row in records
        )

    def get_fundamentals(
        self,
        symbol: str,
        provider: str | None = None,
    ) -> tuple[FundamentalObservation, ...]:
        """Current fundamental metrics of a symbol through OpenBB.

        Exposes market capitalization (``market_cap``) with symbol, source,
        and observation time, equivalent to what the former direct Yahoo
        adapter returned. If omitted, ``provider`` is the vendor configured
        on the instance (default ``yfinance``, keyless).
        """
        provider = self._resolve_provider(provider)
        symbol = symbol.strip().upper()
        if not symbol:
            raise ValueError("symbol must not be blank")

        try:
            records = self._run_symbol(
                "equity.fundamental.metrics",
                provider,
                symbol=symbol,
            )
        except OpenBBGatewayError as exc:
            raise RuntimeError(f"OpenBB fundamentals unavailable: {exc}") from exc

        observed_at = self._clock()
        if observed_at.utcoffset() is None:
            raise ValueError("observation time must be timezone-aware")

        observations: list[FundamentalObservation] = []
        for row in records:
            value = row.get("market_cap")
            if value is None or isinstance(value, bool):
                continue
            try:
                market_cap = Decimal(str(value))
            except (InvalidOperation, ValueError, TypeError) as error:
                raise ValueError("invalid market capitalization") from error
            if not market_cap.is_finite() or market_cap <= 0:
                continue
            observations.append(
                FundamentalObservation(
                    symbol=symbol,
                    metric="market_cap",
                    value=market_cap,
                    source=f"openbb:{provider}",
                    observed_at=observed_at,
                )
            )
        return tuple(observations)

    def get_news(
        self,
        symbol: str | None = None,
        start: datetime | None = None,
        end: datetime | None = None,
        provider: str | None = None,
    ) -> tuple[Any, ...]:
        provider = self._resolve_provider(provider)
        symbol = symbol.strip().upper() if symbol else None
        try:
            if symbol:
                records = self._run_symbol("news.company", provider, symbol=symbol)
            else:
                records = self._gateway.run("news.world", provider)
        except OpenBBGatewayError as exc:
            raise RuntimeError(f"OpenBB news unavailable: {exc}") from exc

        items = []
        for r in records:
            title = r.get("title") or r.get("headline")
            url = r.get("url") or r.get("link")
            pub = r.get("date") or r.get("published_at") or r.get("created_at")
            if title and url:
                items.append({
                    "headline": title.strip(),
                    "summary": r.get("text") or r.get("summary"),
                    "url": url.strip(),
                    "published_at": _as_utc(pub) if pub else datetime.now(UTC),
                    "source": r.get("source", "openbb"),
                })
        return tuple(items)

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
        vendors = _split_vendors(self._resolve_provider(provider))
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
                ts = _as_utc(dt).isoformat()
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
                    "actual": _to_float(r.get("actual")),
                    "forecast": _to_float(r.get("forecast", r.get("consensus"))),
                    "previous": _to_float(r.get("previous")),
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
                "ts": _as_utc(dt).isoformat(),
                "title": f"Earnings: {symbol}",
                "ticker": symbol,
                "importance": "high",
                "actual": _to_float(r.get("eps_actual")),
                "forecast": _to_float(r.get("eps_consensus", r.get("eps_estimated"))),
                "reporting_time": r.get("reporting_time"),
                "source": f"openbb:{provider}",
            })
        return tuple(items)

    # ------------------------------------------------------------------
    # Macro series basket
    # ------------------------------------------------------------------

    # (our series_id, FRED series id, keyless fallbacks [(route, provider, params)])
    # FRED is used first when the account holds a fred_api_key; otherwise the
    # keyless fallbacks (OECD / Federal Reserve / IMF) are tried in order and a
    # failing vendor is skipped. The real source is recorded in ``source``.
    # (our id, FRED series id, keyless fallbacks). Each keyless fallback is
    # (route, provider, params, value field, scale): FRED reports percent while
    # the Federal Reserve / OECD routes report decimals, so rates are scaled x100
    # to keep one unit per series whatever the source; real GDP is stored in
    # billions like FRED GDPC1.
    _US = {"country": "united_states"}
    MACRO_BASKET: tuple[
        tuple[str, str | None, tuple[tuple[str, str, dict[str, Any], str, float], ...]], ...
    ] = (
        ("CPI", "CPIAUCSL", (("economy.cpi", "oecd", {**_US, "transform": "yoy"}, "value", 100.0),)),
        ("CORE_CPI", "CPILFESL", (
            ("economy.cpi", "oecd", {**_US, "transform": "yoy", "expenditure": "all_non_food_non_energy"}, "value", 100.0),
        )),
        ("UNRATE", "UNRATE", (("economy.unemployment", "oecd", dict(_US), "value", 100.0),)),
        ("FEDFUNDS", "DFF", (("fixedincome.rate.effr", "federal_reserve", {}, "rate", 100.0),)),
        ("DGS3M", "DGS3MO", (("fixedincome.government.treasury_rates", "federal_reserve", {}, "month_3", 100.0),)),
        ("DGS2", "DGS2", (("fixedincome.government.treasury_rates", "federal_reserve", {}, "year_2", 100.0),)),
        ("DGS10", "DGS10", (("fixedincome.government.treasury_rates", "federal_reserve", {}, "year_10", 100.0),)),
        ("DGS30", "DGS30", (("fixedincome.government.treasury_rates", "federal_reserve", {}, "year_30", 100.0),)),
        ("GDPC1", "GDPC1", (("economy.gdp.real", "oecd", dict(_US), "value", 1e-9),)),
    )
    # Extra fred_series parameters per FRED id (CPI indexes -> YoY percent).
    FRED_PARAMS: dict[str, dict[str, Any]] = {
        "CPIAUCSL": {"transform": "pc1"},
        "CPILFESL": {"transform": "pc1"},
    }
    # Keyless history window (daily routes return one row per day).
    MACRO_HISTORY_DAYS = 3 * 365

    # FX pairs (yfinance, keyless) stored as macro series ids FX_<PAIR>.
    MACRO_FX: tuple[tuple[str, str], ...] = (
        ("EURUSD", "FX_EURUSD"),
        ("GBPUSD", "FX_GBPUSD"),
        ("USDJPY", "FX_USDJPY"),
        ("USDCHF", "FX_USDCHF"),
        ("USDCAD", "FX_USDCAD"),
        ("AUDUSD", "FX_AUDUSD"),
    )

    def _fred_available(self) -> bool:
        """True when the account holds an OpenBB FRED API key."""
        return bool(self._credentials.get("fred_api_key"))

    def _run_vendors(
        self, attempts: Sequence[tuple[str, str, dict[str, Any]]]
    ) -> list[dict[str, Any]]:
        """Try (route, provider, params) in order; return the first successful result.

        A failing vendor is logged once and skipped; if every attempt fails the
        last error is surfaced.
        """
        last_error: str | None = None
        for route, provider, params in attempts:
            try:
                return self._gateway.run(route, provider, **params)
            except OpenBBGatewayError as exc:
                last_error = f"{provider}: {exc}"
                logger.warning("OpenBB vendor %s skipped for %s: %s", provider, route, exc)
                continue
        if last_error is not None:
            raise RuntimeError(last_error)
        return []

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
        val = _to_float(record.get(field) if isinstance(record, dict) else getattr(record, field, None))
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
                        continue
                    for record in records:
                        row = self._series_row(sid, record, f"openbb:{prov}", now_iso, field, scale)
                        if row is not None:
                            rows.append(row)
                    break  # first keyless vendor that answers
            return rows

        if series_id is not None:
            return fetch_one(series_id)

        items: list[dict[str, Any]] = []
        for sid, _, _ in self.MACRO_BASKET:
            try:
                items.extend(fetch_one(sid))
            except Exception:  # a single series must never break the basket
                logger.exception("Macro series %s unavailable", sid)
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
        """FX rates via yfinance ``currency.price.historical``.

        Stored as macro series ids ``FX_EURUSD`` etc. (daily). Source is
        ``openbb:yfinance``.
        """
        now_iso = self._clock().isoformat().replace("+00:00", "Z")
        end = self._clock()
        start = end - timedelta(days=3)
        rows: list[dict[str, Any]] = []
        for symbol, series_id in self.MACRO_FX:
            try:
                records = self._gateway.run(
                    "currency.price.historical",
                    "yfinance",
                    symbol=symbol,
                    start_date=start.date().isoformat(),
                    end_date=end.date().isoformat(),
                )
            except OpenBBGatewayError as exc:
                logger.warning("OpenBB vendor yfinance skipped for FX %s: %s", symbol, exc)
                continue
            if not records:
                continue
            latest = records[-1]
            val = _to_float(latest.get("close") if isinstance(latest, dict) else getattr(latest, "close", None))
            if val is None:
                continue
            ts = latest.get("date", now_iso[:10]) if isinstance(latest, dict) else now_iso[:10]
            if isinstance(ts, datetime):
                ts = ts.isoformat().replace("+00:00", "Z")
            rows.append({"series_id": series_id, "ts": str(ts), "value": val, "source": "openbb:yfinance"})
        return rows

    # ------------------------------------------------------------------
    # Per-ticker fundamental/ownership/profile kinds
    # ------------------------------------------------------------------

    def get_insider(self, symbol: str, provider: str | None = None) -> list[dict[str, Any]]:
        """Insider trading for ``symbol`` via SEC ``equity.ownership.insider_trading``.

        Never raises out of a refresh: a failing vendor is logged once and an
        empty list is returned.
        """
        provider = provider or self._provider
        symbol = symbol.strip().upper()
        now_iso = self._clock().isoformat().replace("+00:00", "Z")
        try:
            records = self._run_symbol(
                "equity.ownership.insider_trading", provider, symbol=symbol, limit=50
            )
        except OpenBBGatewayError as exc:
            logger.warning("OpenBB insider unavailable for %s: %s", symbol, exc)
            return []
        return [
            {
                "transaction_date": r.get("transaction_date", r.get("date", now_iso[:10])),
                "source": f"openbb:{provider}",
                **({k: v for k, v in r.items() if k not in ("transaction_date", "date")}),
            }
            if isinstance(r, dict)
            else {"transaction_date": now_iso[:10], "source": f"openbb:{provider}"}
            for r in records
        ]

    def get_ratios(self, symbol: str, provider: str | None = None) -> dict[str, Any]:
        """Fundamental ratios for ``symbol`` via yfinance ``equity.fundamental.metrics``.

        Mapped to the keys the ``ratios`` table stores in ``data_json``.
        """
        provider = provider or self._provider
        symbol = symbol.strip().upper()
        try:
            records = self._run_symbol("equity.fundamental.metrics", provider, symbol=symbol)
        except OpenBBGatewayError as exc:
            logger.warning("OpenBB ratios unavailable for %s: %s", symbol, exc)
            return {"source": f"openbb:{provider}", "data": {}}
        return {"source": f"openbb:{provider}", "data": _wide_record(records)}

    def get_ratings(self, symbol: str, provider: str | None = None) -> dict[str, Any]:
        """Analyst consensus for ``symbol`` via yfinance ``equity.estimates.consensus``.

        Mapped to the keys the ``ratings`` table stores in ``data_json``.
        """
        provider = provider or self._provider
        symbol = symbol.strip().upper()
        try:
            records = self._run_symbol("equity.estimates.consensus", provider, symbol=symbol)
        except OpenBBGatewayError as exc:
            logger.warning("OpenBB ratings unavailable for %s: %s", symbol, exc)
            return {"source": f"openbb:{provider}", "data": {}}
        return {"source": f"openbb:{provider}", "data": _wide_record(records)}

    def get_securities(self, symbol: str, provider: str | None = None) -> dict[str, Any]:
        """Identity for ``symbol`` via yfinance ``equity.profile``."""
        provider = provider or self._provider
        symbol = symbol.strip().upper()
        try:
            records = self._run_symbol("equity.profile", provider, symbol=symbol)
        except OpenBBGatewayError as exc:
            logger.warning("OpenBB securities unavailable for %s: %s", symbol, exc)
            return {"symbol": symbol, "name": symbol, "sector": "", "industry": "", "source": f"openbb:{provider}"}
        row = records[0] if records else {}
        if not isinstance(row, dict):
            row = {}
        return {
            "symbol": row.get("symbol", symbol),
            "name": row.get("name", row.get("symbol", symbol)),
            "sector": row.get("sector", ""),
            "industry": row.get("industry") or row.get("industry_category") or "",
            "source": f"openbb:{provider}",
        }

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
                continue
            if len(records) < 2:
                continue
            closes = []
            for r in records:
                if not isinstance(r, dict):
                    continue
                val = _to_float(r.get("close"))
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
        return rows

    def _window(
        self,
        start: datetime | None,
        end: datetime | None,
        back_days: int,
        ahead_days: int,
    ) -> tuple[date, date]:
        today = self._clock().date()
        start_d = start.date() if start is not None else today - timedelta(days=back_days)
        end_d = end.date() if end is not None else today + timedelta(days=ahead_days)
        return start_d, end_d


def _load_openbb_client() -> Any:
    try:
        from openbb import obb
    except ImportError as error:
        raise RuntimeError(
            "OpenBB is not installed; install the project's OpenBB extra to use OpenBBProvider"
        ) from error
    return obb


def _as_utc(value: Any) -> datetime:
    if isinstance(value, date) and not isinstance(value, datetime):
        value = datetime.combine(value, time.min)
    elif hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if not isinstance(value, datetime):
        raise TypeError("OpenBB response dates must be date or datetime values")
    if value.tzinfo is None or value.utcoffset() is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _require_aware_utc(value: datetime, name: str) -> None:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError(f"{name} must be timezone-aware")


def _to_float(value: Any) -> float | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    try:
        result = float(str(value).strip().rstrip("%").replace(",", "") if isinstance(value, str) else value)
    except (TypeError, ValueError):
        return None
    return None if result != result else result  # NaN -> None


def _split_vendors(value: str) -> list[str]:
    return [v.strip() for v in value.split(",") if v.strip()]


def _wide_record(records: Sequence[Any]) -> dict[str, Any]:
    """Flatten a one-row OpenBB result (yfinance metrics/consensus) into
    {field: value}: numbers NaN-safe, strings kept, None and ids dropped."""
    data: dict[str, Any] = {}
    for r in records:
        if not isinstance(r, dict):
            continue
        for key, value in r.items():
            if key in ("symbol", "currency") or value is None:
                continue
            if isinstance(value, str):
                data[key] = value
                continue
            num = _to_float(value)
            if num is not None:
                data[key] = num
    return data
