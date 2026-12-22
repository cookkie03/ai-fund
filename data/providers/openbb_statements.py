"""Balance sheet, income statement and cash flow of a company through OpenBB."""

from __future__ import annotations

import logging
from typing import Any

from data.openbb_gateway import OpenBBGatewayError
from data.providers.openbb_records import to_float

logger = logging.getLogger(__name__)

STATEMENTS: dict[str, str] = {
    "income_statement": "equity.fundamental.income",
    "balance_sheet": "equity.fundamental.balance",
    "cash_flow": "equity.fundamental.cash",
}
# How many periods we keep: a valuation (DCF) needs the history, agents read fewer (data/statement_summary.py).
PERIODS: dict[str, int] = {"annual": 5, "quarterly": 8}
YAHOO_MAX_PERIODS = 5  # OpenBB refuses a higher limit
# The vendor answered: this company does not file with the SEC, or files once a year only.
NOT_FILED = ("Could not find CIK", "Only period='annual'")
MISSING = "missing: the vendor has no such statement"
# Yahoo's names for securities that are not companies.
FUND_TYPES = ("ETF", "MUTUALFUND")


def statement_table(records: list[dict[str, Any]], limit: int) -> dict[str, list[Any]] | str:
    """One statement as lists, newest period first; a value the company did not report is ``None``.

    Example: ``{"period_ending": ["2025-09-30", "2024-09-30"], "goodwill": [7.0, None]}``
    """
    newest = sorted(records, key=lambda r: r["period_ending"], reverse=True)[:limit]
    if not newest:
        return MISSING
    table: dict[str, list[Any]] = {"period_ending": [str(r["period_ending"])[:10] for r in newest]}
    for name in newest[0]:
        if name in ("index", "symbol", "period_ending"):
            continue
        values = [r.get(name) for r in newest]
        values = [v if isinstance(v, str) else to_float(v) for v in values]
        if any(v is not None for v in values):
            table[name] = values
    return table


class OpenBBStatementsMixin:
    """Balance sheet, income statement and cash flow of a company through OpenBB."""

    def get_fundamentals(self, symbol: str, provider: str | None = None) -> dict[str, Any]:
        """The three statements, annual and quarterly; a fund answers that it has none.

        All or nothing: if one call fails the error goes up, so the cache keeps the last complete answer.
        """
        provider = self._resolve_provider(provider)
        symbol = symbol.strip().upper()
        if not symbol:
            raise ValueError("symbol must not be blank")

        error: OpenBBGatewayError | None = None
        data: dict[str, Any] = {}
        try:
            for period, limit in PERIODS.items():
                data[period] = {
                    name: statement_table(self._statement_records(route, provider, symbol, period, limit), limit)
                    for name, route in STATEMENTS.items()
                }
        except OpenBBGatewayError as exc:
            error = exc
        source = f"openbb:{provider}"
        if error is None and any(table != MISSING for tables in data.values() for table in tables.values()):
            return {"source": source, "data": data}

        # The vendor reports a fund like a failure: only the type of the security tells them apart.
        security_type = self._security_type(symbol)
        if security_type in FUND_TYPES:
            return {"source": source, "data": {"not_applicable": f"{security_type}: a fund has no financial statements"}}
        if error is not None:
            raise RuntimeError(f"OpenBB financial statements unavailable: {error}") from error
        if security_type is None:
            raise RuntimeError(f"No financial statements for {symbol}, and its security type is unknown")
        return {"source": source, "data": {}}

    def _statement_records(
        self, route: str, provider: str, symbol: str, period: str, limit: int
    ) -> list[dict[str, Any]]:
        vendor_period = "quarter" if period == "quarterly" and provider != "sec" else period
        if provider == "yfinance":
            limit = min(limit, YAHOO_MAX_PERIODS)
        try:
            return self._run_symbol(route, provider, symbol=symbol, period=vendor_period, limit=limit)
        except OpenBBGatewayError as exc:
            if any(text in str(exc) for text in NOT_FILED):
                return []
            raise

    def _security_type(self, symbol: str) -> str | None:
        """Yahoo's type of a security (``EQUITY``, ``ETF``...); ``None`` when it cannot be read."""
        try:
            records = self._run_symbol("equity.profile", "yfinance", symbol=symbol)
        except OpenBBGatewayError as exc:
            logger.warning("Security type of %s unreadable: %s", symbol, exc)
            return None
        return records[0].get("issue_type") if records else None
