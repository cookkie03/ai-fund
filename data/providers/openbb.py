"""Adapter OpenBB verso il contratto interno di dati di mercato.

OpenBB è l'unico data layer per tutti i vendor che copre (yfinance compreso):
nessun adapter diretto duplicato è ammesso. Questo provider delega ogni
chiamata a :class:`data.openbb_gateway.OpenBBGateway` e lascia che sia il
gateway a validare route e provider, applicare le credenziali e normalizzare
le date in UTC.

Nessun tipo o namespace OpenBB attraversa questo module al di fuori del
gateway.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, date, datetime, time
from decimal import Decimal, InvalidOperation
from typing import Any

from ..models import FundamentalObservation, PriceBar
from ..openbb_gateway import OpenBBGateway, OpenBBGatewayError


class OpenBBProvider:
    """Normalizza i dati OpenBB nel contratto interno.

    Il vendor (sottoproduttore OpenBB) viene passato per ogni tipo di dato
    invece di essere hardcoded: ``yfinance`` è il default keyless per prezzi
    e fondamentali, mentre i calendari usano il vendor configurato.
    """

    def __init__(
        self,
        client: Any | None = None,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        provider: str = "yfinance",
    ) -> None:
        self._client = client if client is not None else _load_openbb_client()
        self._clock = clock
        self._gateway = OpenBBGateway(self._client)
        # Vendor OpenBB usato di default quando il metodo non ne riceve uno
        # esplicito (è il valore configurato nelle impostazioni dell'ufficio).
        self._provider = provider

    def _resolve_provider(self, provider: str | None) -> str:
        return provider or self._provider

    def get_ohlcv_history(
        self,
        symbol: str,
        start: datetime,
        end: datetime,
        interval: str = "1d",
        provider: str | None = None,
    ) -> tuple[PriceBar, ...]:
        """Storico OHLCV di un simbolo attraverso OpenBB.

        ``provider`` è il sottoproduttore OpenBB; se omesso si usa il vendor
        configurato sull'istanza (default ``yfinance``, keyless).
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
            records = self._gateway.run(
                "equity.price.historical",
                provider,
                symbol=symbol,
                start_date=start.date().isoformat(),
                end_date=end.date().isoformat(),
                interval=interval,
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
        """Metriche fondamentali correnti di un simbolo attraverso OpenBB.

        Espone la capitalizzazione di mercato (``market_cap``) con simbolo,
        fonte e istante di osservazione, equivalente a quanto restituiva
        l'ex adapter diretto Yahoo. Se omesso, ``provider`` è il vendor
        configurato sull'istanza (default ``yfinance``, keyless).
        """
        provider = self._resolve_provider(provider)
        symbol = symbol.strip().upper()
        if not symbol:
            raise ValueError("symbol must not be blank")

        try:
            records = self._gateway.run(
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
        try:
            if symbol:
                records = self._gateway.run(
                    "news.company",
                    provider,
                    symbol=symbol.upper().strip(),
                )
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
        """Calendario macroeconomico attraverso OpenBB.

        Se omesso, ``provider`` è il vendor configurato sull'istanza
        (default ``fmp``; nessun vendor keyless serve ``economy.calendar``,
        per cui serve una credenziale configurata).
        """
        provider = self._resolve_provider(provider)
        try:
            records = self._gateway.run("economy.calendar", provider)
        except OpenBBGatewayError as exc:
            raise RuntimeError(f"OpenBB econ calendar unavailable: {exc}") from exc

        items = []
        for r in records:
            title = r.get("event") or r.get("title") or r.get("name")
            dt = r.get("date") or r.get("time") or r.get("timestamp")
            if title and dt:
                items.append({
                    "kind": "macro",
                    "ts": _as_utc(dt).isoformat(),
                    "title": str(title).strip(),
                    "country": r.get("country"),
                    "importance": r.get("importance"),
                    "actual": _to_float(r.get("actual")),
                    "forecast": _to_float(r.get("forecast")),
                    "previous": _to_float(r.get("previous")),
                    "source": f"openbb:{provider}",
                })
        return tuple(items)

    def get_earnings_calendar(
        self,
        start: datetime | None = None,
        end: datetime | None = None,
        tickers: list[str] | None = None,
        provider: str | None = None,
    ) -> tuple[Any, ...]:
        """Calendario degli utili attraverso OpenBB.

        Se omesso, ``provider`` è il vendor configurato sull'istanza
        (default ``fmp``, l'unico vendor che serve ``equity.calendar.earnings``;
        richiede credenziale configurata).
        """
        provider = self._resolve_provider(provider)
        try:
            kwargs: dict[str, Any] = {}
            if tickers:
                kwargs["symbol"] = ",".join(tickers)
            records = self._gateway.run("equity.calendar.earnings", provider, **kwargs)
        except OpenBBGatewayError as exc:
            raise RuntimeError(f"OpenBB earnings calendar unavailable: {exc}") from exc

        items = []
        for r in records:
            symbol = r.get("symbol") or r.get("ticker")
            dt = r.get("date") or r.get("report_date") or r.get("time")
            if symbol and dt:
                items.append({
                    "kind": "earnings",
                    "ts": _as_utc(dt).isoformat(),
                    "title": f"Earnings: {symbol.upper()}",
                    "ticker": symbol.upper(),
                    "importance": "high",
                    "actual": _to_float(r.get("eps_actual")),
                    "forecast": _to_float(r.get("eps_estimated")),
                    "source": f"openbb:{provider}",
                })
        return tuple(items)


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
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None
