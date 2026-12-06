"""Modelli di dati indipendenti dal provider."""

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal


@dataclass(frozen=True)
class FundamentalObservation:
    """Un dato fondamentale puntuale con istante di osservazione.

    Non è una serie point-in-time utilizzabile per backtest: è l'osservazione
    corrente restituita dal vendor (es. capitalizzazione di mercato) con la
    fonte e l'istante in cui è stata rilevata.
    """

    symbol: str
    metric: str
    value: Decimal
    source: str
    observed_at: datetime


@dataclass(frozen=True)
class PriceBar:
    """Barra OHLCV normalizzata, con timestamp e raccolta in UTC.

    I valori numerici restano ``Decimal`` per evitare che la conversione a
    ``float`` introduca perdita di precisione prima dei calcoli finanziari.
    ``source`` e ``raw_payload`` conservano la provenienza necessaria alla
    verifica e alla deduplicazione delle osservazioni.
    """

    symbol: str
    interval: str
    timestamp: datetime
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal
    volume: Decimal
    source: str
    collected_at: datetime
    publication_date: datetime | None = None
    reference_date: datetime | None = None
    raw_payload: str = "{}"
