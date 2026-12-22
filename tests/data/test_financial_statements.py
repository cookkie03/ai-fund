"""Financial statements: nothing invented, missing values explicit, a fund is not an error."""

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

    def run(self, route, provider, **params):
        self.calls.append((route, provider, params.get("period")))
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
    assert answer["data"]["annual"]["cash_flow"]["net_cash_from_operating_activities"] == [32.0]
    assert "data_json" not in answer


def test_a_company_without_any_statement_is_reported_missing(world) -> None:
    world.provider = _provider(EQUITY)
    assert CacheMarketDataAdapter(world.cache).financials("AAPL") == {
        "symbol": "AAPL", "missing": "no fundamentals available for this ticker"
    }
