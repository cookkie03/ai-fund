"""Short view of the stored financial statements: the key lines an agent reads, same names for every vendor."""

from __future__ import annotations

from typing import Any

# The database keeps more periods (data/providers/openbb_statements.py); an agent reads these.
PERIODS_SHOWN = {"annual": 3, "quarterly": 5}

FOREIGN_COMPANY = (
    "The SEC has statements of US filers only: for a foreign company set data.vendor.fundamentals to yfinance"
)

# our name: (SEC name, Yahoo name). Both vendors give payments (capital expenditure, dividends...) as negative numbers.
KEY_LINES: dict[str, dict[str, tuple[str, ...]]] = {
    "income_statement": {
        "revenue": ("total_revenue",),
        "gross_profit": ("total_gross_profit", "gross_profit"),
        "operating_income": ("total_operating_income", "operating_income"),
        "interest_expense": ("total_interest_expense", "interest_expense"),
        "net_income": ("net_income",),
        "diluted_eps": ("diluted_eps", "diluted_earnings_per_share"),
        "diluted_shares": ("weighted_ave_diluted_shares_os", "weighted_average_diluted_shares_outstanding"),
    },
    "balance_sheet": {
        "cash": ("cash_and_equivalents", "cash_and_cash_equivalents"),
        "short_term_investments": ("short_term_investments",),
        "current_assets": ("total_current_assets",),
        "total_assets": ("total_assets",),
        "current_liabilities": ("total_current_liabilities", "current_liabilities"),
        "short_term_debt": ("short_term_debt", "current_debt"),
        "current_part_of_long_term_debt": ("current_portion_of_long_term_debt",),  # Yahoo: inside short_term_debt
        "long_term_debt": ("long_term_debt",),
        "total_liabilities": ("total_liabilities", "total_liabilities_net_minority_interest"),
        "equity": ("total_equity", "total_common_equity"),
    },
    "cash_flow": {
        "operating_cash_flow": ("net_cash_from_operating_activities", "operating_cash_flow"),
        "capital_expenditure": ("purchase_of_plant_property_and_equipment", "capital_expenditure"),
        "dividends_paid": ("payment_of_dividends", "cash_dividends_paid"),
        "buybacks": ("repurchase_of_common_equity",),
    },
}


def _short(value: Any) -> Any:
    """``22.0`` as ``22``: figures in the billions are shorter to read."""
    return int(value) if isinstance(value, float) and value.is_integer() else value


def _key_lines(statement: str, table: dict[str, list[Any]], shown: int) -> dict[str, Any]:
    """The key lines of one statement; the ones the company did not report are listed by name."""
    summary: dict[str, Any] = {"period_ending": table["period_ending"][:shown]}
    if "reported_currency" in table:
        summary["currency"] = table["reported_currency"][0]
    not_reported = []
    for name, vendor_names in KEY_LINES[statement].items():
        values = next((table[v][:shown] for v in vendor_names if v in table), [])
        if any(value is not None for value in values):
            summary[name] = [_short(value) for value in values]
        else:
            not_reported.append(name)
    if "operating_cash_flow" in summary and "capital_expenditure" in summary:
        pairs = zip(summary["operating_cash_flow"], summary["capital_expenditure"], strict=True)
        summary["free_cash_flow"] = [None if None in pair else pair[0] + pair[1] for pair in pairs]
    if not_reported:
        summary["not_reported"] = not_reported
    return summary


def summarize_statements(symbol: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """What the ``financials`` tool answers from the stored rows, newest first."""
    if not rows:
        return {"symbol": symbol, "missing": f"no financial statements for this ticker. {FOREIGN_COMPANY}"}
    row = rows[0]
    answer = {name: row[name] for name in ("symbol", "source", "fetched_at", "stale")}
    data = row["data"]
    if "not_applicable" in data:
        return {**answer, **data}
    if "annual" not in data:  # saved when this table held the market capitalisation only
        reason = f". The last download failed. {FOREIGN_COMPANY}" if row["stale"] else ""
        return {**answer, "missing": f"statements not downloaded yet{reason}"}
    for period, shown in PERIODS_SHOWN.items():
        answer[period] = {
            name: table if isinstance(table, str) else _key_lines(name, table, shown)
            for name, table in data[period].items()
        }
    return answer
