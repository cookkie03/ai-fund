"""The project's contract for data vendors: what every vendor adapter must be able to do."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Protocol

# Q (Luca): these classes look incomplete. Why are they empty, and what are they for?
# A: a Protocol is a contract, not working code: it only says "whoever sells us prices must have a
# method with this name and these inputs". The `...` is Python for "nothing here on purpose". The
# working code is in data/providers/ (openbb.py, alpaca_news.py).
#
# Q (Luca): what if a vendor has no get_fundamentals, or calls it something else?
# A: our names are ours, not the vendor's. The adapter translates: OpenBBProvider.get_fundamentals calls
# OpenBB's `equity.fundamental.balance`, `.income` and `.cash`. If the vendor does not serve that data, OpenBBGateway raises an
# error that lists the vendors that do; the refresh reports it and the other data keep flowing.


class MarketDataProtocol(Protocol):
    """A vendor of price bars."""

    def get_ohlcv_history(
        self,
        symbol: str,
        start: datetime,
        end: datetime,
        interval: str = "1d",
    ) -> Any: ...


class NewsProtocol(Protocol):
    """A vendor of news."""

    def get_news(self, symbol: str, start: datetime, end: datetime) -> Any: ...


class DataVendor(MarketDataProtocol, Protocol):
    """A vendor of everything else the cache stores, prices included (today: ``OpenBBProvider``)."""

    def get_fundamentals(self, symbol: str) -> Any: ...

    def get_ratios(self, symbol: str) -> Any: ...

    def get_ratings(self, symbol: str) -> Any: ...

    def get_insider(self, symbol: str) -> Any: ...

    def get_securities(self, symbol: str) -> Any: ...

    def get_earnings_calendar(self, *, tickers: list[str] | None = None) -> Any: ...

    def get_econ_calendar(self) -> Any: ...

    def get_macro_series(self, series_id: str | None = None) -> Any: ...

    def get_fx_rates(self) -> Any: ...

    def get_sector_performance(self) -> Any: ...
