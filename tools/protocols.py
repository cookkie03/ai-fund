"""Data and broker protocols the agent environment reads through."""

from __future__ import annotations

from typing import Any, Protocol, runtime_checkable


@runtime_checkable
class MarketData(Protocol):
    """Protocol for financial market data provider returning plain dicts/lists."""

    def quote(self, symbol: str) -> dict[str, Any]: ...

    def ohlcv(
        self, symbol: str, interval: str = "1d", limit: int = 100
    ) -> list[dict[str, Any]]: ...

    def news(
        self, symbol: str | None = None, theme: str | None = None, limit: int = 10
    ) -> list[dict[str, Any]]: ...

    def ratings(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]: ...

    def insiders(self, symbol: str, limit: int = 20) -> list[dict[str, Any]]: ...

    def financials(self, symbol: str) -> dict[str, Any] | list[dict[str, Any]]: ...

    def ratios(self, symbol: str) -> dict[str, Any]: ...

    def earnings_dates(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]: ...

    def macro(self, series_id: str) -> list[dict[str, Any]] | dict[str, Any]: ...

    def econ_calendar(self, limit: int = 20) -> list[dict[str, Any]]: ...

    def sector_perf(self) -> list[dict[str, Any]] | dict[str, Any]: ...


@runtime_checkable
class BrokerReader(Protocol):
    """Protocol for reading account, positions, and orders from a broker."""

    def get_account(self) -> Any: ...

    def get_positions(self) -> tuple[Any, ...] | list[Any]: ...

    def get_orders(self, query: Any = None) -> tuple[Any, ...] | list[Any]: ...
