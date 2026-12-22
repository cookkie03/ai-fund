"""The earnings embargo from the user's setting to a refused order, on both paths that buy."""

from datetime import UTC, datetime
from decimal import Decimal

import pytest

from bootstrap import build_test_office
from execution.risk_gate import GateOrder, RiskGateContext, RiskGateLimits, guard_earnings_date
from execution.risk_limits import RiskLimitsStore, defaults_from_settings
from runtime.commands import ApproveOrder
from runtime.core import Runtime
from storage.office_db import OfficeDB
from tests.workflows.test_office import FakeMarketData
from workflows.cycle import CycleRunner

NOW = datetime(2026, 11, 16, 15, 0, tzinfo=UTC)  # Monday
DRAFT = {"symbol": "AAPL", "side": "buy", "entry": 150, "stop": 140, "take_profit": 170,
         "quantity": 10, "risk_reward": 2, "risk_amount": 100, "notional": 1500}


class Earnings(FakeMarketData):
    """Market data whose earnings answer each test chooses: a list of rows or an error."""

    answer: list | Exception = [{"date": day} for day in ("2027-02-01", "2026-11-18", "2026-08-01")]

    def earnings_dates(self, symbol):
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


@pytest.fixture
def earnings() -> Earnings:
    return Earnings()


@pytest.fixture
def office(tmp_path, earnings):
    db = OfficeDB(tmp_path / "office.db")
    return build_test_office(db=db, market_data=earnings, clock=lambda: NOW, approval_mode="manual")


def _set_embargo(office, days: int) -> None:
    store = RiskLimitsStore(office.db, defaults_from_settings(office.settings.limits))
    with office.db.transaction():
        store.update({"earnings_embargo_days": days}, "test", "luca")


def _buy(office):
    runner = CycleRunner(
        db=office.db, backend=office.backend, env=office.get_env(), order_flow=office.order_flow,
        clock=office.clock, settings=office.settings, registry=None, ticker="AAPL", cycle_id=0,
    )
    return runner._process_order_flow("buy", {"draft": DRAFT})


def test_buy_two_days_before_earnings_is_allowed_by_default(office):
    assert _buy(office).status == "pending"


def test_embargo_set_by_the_user_refuses_the_buy(office):
    _set_embargo(office, 2)
    outcome = _buy(office)
    assert any("2026-11-18" in reason for reason in outcome.reasons)


def test_embargo_shorter_than_the_distance_allows_the_buy(office):
    _set_embargo(office, 1)
    assert _buy(office).status == "pending"


def test_no_known_date_allows_the_buy_with_a_warning(office, earnings, caplog):
    earnings.answer = [{"date": "2026-08-01"}]
    _set_embargo(office, 2)
    assert _buy(office).status == "pending"
    assert any("No earnings date known for AAPL" in r.getMessage() for r in caplog.records)


@pytest.mark.parametrize("answer", [
    RuntimeError("vendor down"),
    [{"date": "not a date"}],
    [{"date": "2026-08-01", "stale": True}],  # old rows only, because the refresh failed
])
def test_failed_lookup_blocks_the_buy(office, earnings, answer):
    earnings.answer = answer
    _set_embargo(office, 2)
    outcome = _buy(office)
    assert any("could not be read" in reason for reason in outcome.reasons)


def test_failed_lookup_changes_nothing_when_the_embargo_is_off(office, earnings):
    earnings.answer = RuntimeError("vendor down")
    assert _buy(office).status == "pending"


def test_failed_lookup_never_blocks_a_sell():
    order = GateOrder("AAPL", "sell", Decimal(1), Decimal(150), Decimal(160), Decimal(140), "tech")
    ctx = RiskGateContext(equity=Decimal(1000), cash=Decimal(1000), earnings_date_unreadable=True,
                          limits=RiskGateLimits(earnings_blackout_trading_days=2))
    assert guard_earnings_date(order, ctx).ok


def test_embargo_is_checked_again_when_the_order_is_approved(office):
    order_id = _buy(office).order_id
    _set_embargo(office, 2)
    result = Runtime(office=office).execute(ApproveOrder(order_id=order_id, confirm=True), actor="luca")
    assert not result.ok
    assert any("2026-11-18" in reason for reason in result.reasons)
    assert office.db.get_order(order_id)["approval_status"] == "rejected"
