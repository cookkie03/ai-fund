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

from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime, time, timedelta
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
        credentials: Mapping[str, str] | None = None,
    ) -> None:
        self._client = client if client is not None else _load_openbb_client()
        self._clock = clock
        # ``credentials``: chiavi OpenBB del conto, applicate a ogni chiamata.
        self._gateway = OpenBBGateway(self._client, credentials=credentials)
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

        ``provider`` può elencare più vendor separati da virgola (default
        ``nasdaq,fred``): i risultati vengono uniti e deduplicati. ``nasdaq``
        è keyless; un vendor che fallisce (es. ``fred`` senza chiave) viene
        saltato finché almeno uno risponde. Finestra di default: oggi → +7
        giorni (Nasdaq fa una richiesta per giorno e blocca le raffiche).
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
        """Calendario degli utili attraverso OpenBB.

        Default vendor ``nasdaq`` (keyless). Il comando OpenBB lavora per
        finestra di date (default oggi → +14 giorni): il filtro per
        ``tickers`` è applicato qui, non dal vendor.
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
