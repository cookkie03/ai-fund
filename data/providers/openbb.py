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
from data.providers.openbb_records import as_utc, require_aware_utc, split_vendors, to_float, wide_record
from data.providers.openbb_macro import OpenBBMacroMixin

logger = logging.getLogger(__name__)

# Canonical agent intervals -> OpenBB/vendor spellings. Values not present
# pass through unchanged (e.g. 1m, 5m, 15m, 1h, 1d). The returned PriceBar
# keeps the canonical interval.
_OHLCV_INTERVAL_TO_VENDOR: dict[str, str] = {"1w": "1W"}


class OpenBBProvider(OpenBBMacroMixin):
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
        require_aware_utc(start, "start")
        require_aware_utc(end, "end")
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
        require_aware_utc(collected_at, "clock result")
        return tuple(
            PriceBar(
                symbol=symbol,
                interval=interval,
                timestamp=as_utc(row.get("date")),
                open=Decimal(str(row["open"])),
                high=Decimal(str(row["high"])),
                low=Decimal(str(row["low"])),
                close=Decimal(str(row["close"])),
                volume=Decimal(str(row["volume"])),
                source=f"openbb:{provider}",
                collected_at=collected_at,
                reference_date=as_utc(row.get("date")),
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
                    "published_at": as_utc(pub) if pub else datetime.now(UTC),
                    "source": r.get("source", "openbb"),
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
        return {"source": f"openbb:{provider}", "data": wide_record(records)}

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
        return {"source": f"openbb:{provider}", "data": wide_record(records)}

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


