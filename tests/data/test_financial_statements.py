"""Financial statements: nothing invented, missing values explicit, a fund is not an error."""

import json
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace

import pytest

from data.cache import DataCache
from data.market_data_setup import CacheMarketDataAdapter
from data.openbb_gateway import OpenBBGateway, OpenBBGatewayError
from data.providers.openbb import OpenBBProvider
from storage.office_db import OfficeDB

NAN = float("nan")
BALANCE, INCOME, CASH = (f"equity.fundamental.{name}" for name in ("balance", "income", "cash"))


def _row(year: int, **lines) -> dict:
    return {"index": 0, "period_ending": datetime(year, 9, 30, tzinfo=UTC), "reported_currency": "USD", **lines}


class _Gateway:
    """Answers per route; an exception is raised, an unknown route is empty."""

    def __init__(self, answers: dict) -> None:
        self.answers = answers
        self.calls: list[tuple] = []
        self.limits: list[int] = []

    def run(self, route, provider, **params):
        self.calls.append((route, provider, params.get("period")))
        self.limits.append(params.get("limit", 0))
        answer = self.answers.get((route, params.get("period")), self.answers.get(route, []))
        if isinstance(answer, Exception):
            raise answer
        return [dict(row) for row in answer]


def _provider(answers: dict, vendor: str = "sec") -> OpenBBProvider:
    provider = OpenBBProvider(client=object(), provider=vendor)
    provider._gateway = _Gateway(answers)
    return provider


COMPANY = {
    BALANCE: [_row(2024, total_assets=100, goodwill=NAN), _row(2025, total_assets=110, goodwill=7.0)],
    INCOME: [_row(2025, net_income=22.0, rd_expense=NAN)],
    CASH: [_row(2025, net_cash_from_operating_activities=32.0)],
}
ETF = {"equity.profile": [{"symbol": "SPY", "issue_type": "ETF"}]}
EQUITY = {"equity.profile": [{"symbol": "AAPL", "issue_type": "EQUITY"}]}
DOWN = OpenBBGatewayError("HTTP 503")


def test_statements_are_newest_first_and_a_missing_value_is_none() -> None:
    provider = _provider(COMPANY)
    answer = provider.get_fundamentals("aapl")
    assert answer["source"] == "openbb:sec"
    assert answer["data"]["annual"]["balance_sheet"] == {
        "period_ending": ["2025-09-30", "2024-09-30"],
        "reported_currency": ["USD", "USD"],
        "total_assets": [110.0, 100.0],
        "goodwill": [7.0, None],
    }
    assert "rd_expense" not in answer["data"]["annual"]["income_statement"]  # never reported
    assert {period for _, _, period in provider._gateway.calls} == {"annual", "quarterly"}


def test_a_missing_statement_says_so() -> None:
    data = _provider({**COMPANY, CASH: []}).get_fundamentals("AAPL")["data"]
    assert data["annual"]["cash_flow"].startswith("missing")
    assert data["annual"]["income_statement"]["net_income"] == [22.0]


def test_a_company_that_files_once_a_year_has_no_quarters() -> None:
    once_a_year = OpenBBGatewayError("ACME files 20-F (annual only)... Only period='annual' is available.")
    answers = {**COMPANY, **{(route, "quarterly"): once_a_year for route in (BALANCE, INCOME, CASH)}}
    data = _provider(answers).get_fundamentals("ACME")["data"]
    assert data["annual"]["income_statement"]["net_income"] == [22.0]
    assert data["quarterly"]["income_statement"].startswith("missing")


def test_yahoo_calls_a_quarter_by_its_own_name() -> None:
    provider = _provider(COMPANY, vendor="yfinance")
    provider.get_fundamentals("AAPL")
    assert max(provider._gateway.limits) == 5  # OpenBB refuses more
    assert {(vendor, period) for _, vendor, period in provider._gateway.calls} == {
        ("yfinance", "annual"), ("yfinance", "quarter")
    }


@pytest.mark.parametrize("statements", [{}, {INCOME: DOWN}], ids=["empty answer", "vendor error"])
def test_a_fund_has_no_statements_and_that_is_not_an_error(statements: dict) -> None:
    data = _provider({**statements, **ETF}).get_fundamentals("SPY")["data"]
    assert data == {"not_applicable": "ETF: a fund has no financial statements"}


def test_a_failure_on_a_company_is_an_error() -> None:
    with pytest.raises(RuntimeError, match="HTTP 503"):
        _provider({**COMPANY, CASH: DOWN, **EQUITY}).get_fundamentals("AAPL")


def test_a_failure_stays_an_error_when_the_type_is_unreadable_too() -> None:
    with pytest.raises(RuntimeError, match="HTTP 503"):
        _provider({INCOME: DOWN, "equity.profile": OpenBBGatewayError("Yahoo down")}).get_fundamentals("SPY")
    with pytest.raises(RuntimeError, match="type is unknown"):
        _provider({}).get_fundamentals("SPY")


# --- the gateway: what OpenBB makes up -----------------------------------------


def _gateway_records(response) -> list[dict]:
    obb = SimpleNamespace(
        coverage=SimpleNamespace(commands={".equity.fundamental.balance": ["sec"]}),
        equity=SimpleNamespace(fundamental=SimpleNamespace(balance=lambda **_: response)),
    )
    return OpenBBGateway(obb).run(BALANCE, "sec", symbol="AAPL")


def test_lines_worked_out_by_openbb_are_blank_and_a_reported_zero_stays() -> None:
    sources = {
        "goodwill": {"2025-09-30": "us-gaap:Goodwill"},
        "total_noncurrent_assets": {"2025-09-30": "imputed-rollup: goodwill(+)"},
        "redeemable_noncontrolling_interest": {"2025-09-30": "imputed-zero: a - b"},
    }
    row = {
        "period_ending": date(2025, 9, 30), "goodwill": 0.0,
        "total_noncurrent_assets": 7.0, "redeemable_noncontrolling_interest": 0.0,
    }
    response = SimpleNamespace(
        results=[row], to_df=lambda: [row],
        extra={"results_metadata": {"fields": {name: {"sources": days} for name, days in sources.items()}}},
    )
    record = _gateway_records(response)[0]
    assert record["goodwill"] == 0.0
    assert record["total_noncurrent_assets"] is None
    assert record["redeemable_noncontrolling_interest"] is None


def test_an_empty_openbb_answer_is_no_records() -> None:
    from openbb_core.app.model.obbject import OBBject

    assert _gateway_records(OBBject(results=[])) == []


# --- through the cache, up to the analyst --------------------------------------


@pytest.fixture
def world(tmp_path):
    state = SimpleNamespace(now=datetime(2026, 12, 7, 12, tzinfo=UTC), provider=_provider(COMPANY))
    state.db = OfficeDB(tmp_path / "office.db")
    state.cache = DataCache(
        state.db, {"fundamentals": lambda symbol: state.provider.get_fundamentals(symbol)}, clock=lambda: state.now
    )
    yield state
    state.db.close()


def _rows(world) -> int:
    return world.db.connection.execute("SELECT COUNT(*) FROM fundamentals").fetchone()[0]


def test_unchanged_statements_are_one_row_with_a_new_fetch_time(world) -> None:
    first = world.cache.get("fundamentals", "AAPL").fetched_at
    world.now += timedelta(days=1)
    assert world.cache.get("fundamentals", "AAPL", force=True).fetched_at > first
    assert _rows(world) == 1

    world.provider = _provider({**COMPANY, INCOME: [_row(2026, net_income=25.0)]})
    world.now += timedelta(days=1)
    latest = world.cache.get("fundamentals", "AAPL", force=True)[0]
    assert latest["data"]["annual"]["income_statement"]["net_income"] == [25.0]
    assert _rows(world) == 2


def test_a_failed_refresh_keeps_the_last_statements_marked_stale(world) -> None:
    world.cache.get("fundamentals", "AAPL")
    world.provider = _provider({**COMPANY, CASH: DOWN, **EQUITY})
    world.now += timedelta(days=8)
    answer = CacheMarketDataAdapter(world.cache).financials("aapl")
    assert answer["stale"] is True and answer["fetched_at"].startswith("2026-12-07")
    assert answer["annual"]["cash_flow"]["operating_cash_flow"] == [32]


def test_a_company_without_any_statement_is_reported_missing(world) -> None:
    world.provider = _provider(EQUITY)
    missing = CacheMarketDataAdapter(world.cache).financials("ACME")["missing"]
    assert missing.startswith("no financial statements")
    assert "data.vendor.fundamentals to yfinance" in missing


def test_a_company_the_sec_does_not_know_is_an_answer_not_a_failure() -> None:
    unknown = OpenBBGatewayError("Could not find CIK for symbol: ACME")
    answer = _provider({**EQUITY, INCOME: unknown, BALANCE: unknown, CASH: unknown}).get_fundamentals("ACME")
    assert answer["data"] == {}


def test_a_row_with_the_market_cap_only_is_not_shown_as_statements(world) -> None:
    old = {"source": "openbb:yfinance", "data": {"market_cap": 1}}
    cache = DataCache(world.db, {"fundamentals": lambda symbol: old}, clock=lambda: world.now)
    answer = CacheMarketDataAdapter(cache).financials("AAPL")
    assert answer["missing"] == "statements not downloaded yet" and "market_cap" not in str(answer)


# --- the short view -------------------------------------------------------------


def test_free_cash_flow_needs_both_parts_and_absent_lines_are_named(world) -> None:
    flows = [
        _row(2025, net_cash_from_operating_activities=32.0, purchase_of_plant_property_and_equipment=-7.0),
        _row(2024, net_cash_from_operating_activities=31.0, purchase_of_plant_property_and_equipment=NAN),
    ]
    world.provider = _provider({**COMPANY, CASH: flows})
    table = CacheMarketDataAdapter(world.cache).financials("AAPL")["annual"]["cash_flow"]
    assert table["free_cash_flow"] == [25, None]
    assert table["currency"] == "USD"
    assert table["not_reported"] == ["dividends_paid", "buybacks"]


def _vendor_models(vendor: str) -> dict:
    if vendor == "sec":
        from openbb_sec.models.balance_sheet import SecBalanceSheetData as balance
        from openbb_sec.models.cash_flow import SecCashFlowStatementData as cash
        from openbb_sec.models.income_statement import SecIncomeStatementData as income

        return {route: list(model.model_fields) for route, model in ((BALANCE, balance), (INCOME, income), (CASH, cash))}
    from openbb_core.provider.utils.helpers import to_snake_case
    from openbb_yfinance.models.balance_sheet import YFinanceBalanceSheetData as balance
    from openbb_yfinance.models.cash_flow import YFinanceCashFlowStatementData as cash
    from openbb_yfinance.models.income_statement import YFinanceIncomeStatementData as income
    from yfinance.const import fundamentals_keys

    names = {}
    for route, model, key in ((BALANCE, balance, "balance-sheet"), (INCOME, income, "financials"), (CASH, cash, "cash-flow")):
        lines = {to_snake_case(line): 1.0 for line in fundamentals_keys[key]}
        names[route] = list(model.model_validate({"period_ending": "2025-09-30 00:00:00", **lines}).model_dump())
    return names


@pytest.mark.parametrize("vendor", ["sec", "yfinance"])
def test_a_company_that_reports_every_line_fits_in_a_short_answer(world, vendor: str) -> None:
    """Field names come from the installed OpenBB: a renamed one would show up as not reported."""
    text_fields = {"period_ending", "fiscal_period", "fiscal_year", "reported_currency"}
    answers = {
        route: [_row(year, **{f: 391_035_000_000.0 for f in fields if f not in text_fields}) for year in range(2018, 2026)]
        for route, fields in _vendor_models(vendor).items()
    }
    world.provider = _provider(answers, vendor)
    answer = CacheMarketDataAdapter(world.cache).financials("AAPL")

    not_reported = [n for p in ("annual", "quarterly") for table in answer[p].values() for n in table.get("not_reported", [])]
    assert set(not_reported) <= ({"current_part_of_long_term_debt"} if vendor == "yfinance" else set())
    assert len(answer["quarterly"]["balance_sheet"]["period_ending"]) == 5
    assert len(json.dumps(answer)) < 5_000
    stored = world.db.connection.execute("SELECT data_json FROM fundamentals").fetchone()[0]
    assert len(json.loads(stored)["quarterly"]["balance_sheet"]["period_ending"]) == 8
