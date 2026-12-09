"""Provider-independent data models."""

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal


@dataclass(frozen=True)
class FundamentalObservation:
    """A point-in-time fundamental datum with observation time.

    It is not a point-in-time series usable for backtests: it is the current
    observation returned by the vendor (e.g. market capitalization) with the
    source and the time it was detected.
    """

    symbol: str
    metric: str
    value: Decimal
    source: str
    observed_at: datetime


@dataclass(frozen=True)
class PriceBar:
    """Normalized OHLCV bar, with timestamp and collection in UTC.

    Numeric values remain ``Decimal`` to avoid precision loss from conversion
    to ``float`` before financial calculations. ``source`` and ``raw_payload``
    retain the provenance needed for verification and deduplication of
    observations.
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
