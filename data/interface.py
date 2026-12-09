"""Internal contract for market data providers."""

from datetime import datetime
from typing import Protocol

from .models import PriceBar


class MarketDataProvider(Protocol):
    def get_ohlcv_history(
        self,
        symbol: str,
        start: datetime,
        end: datetime,
        interval: str = "1d",
    ) -> tuple[PriceBar, ...]:
        """Returns normalized OHLCV bars over the half-open interval.

        ``start`` is included and ``end`` is excluded. Provider errors remain
        errors: they must not be turned into an empty sequence.
        """
        ...
