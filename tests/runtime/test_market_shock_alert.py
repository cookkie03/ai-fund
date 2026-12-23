"""Market shock alert: SPY and TLT against the previous close, with a fake vendor and a real database."""

import json
from datetime import UTC, date, datetime, time, timedelta

import pytest

from bootstrap import build_test_office
from data.cache import DataCache
from runtime.alert_jobs import MarketShockJob
from runtime.core import Runtime
from storage.office_db import OfficeDB
from tests.fakes.bracket_broker import FakeBracketBroker

TUESDAY = date(2026, 12, 8)
MONDAY = date(2026, 12, 7)


def new_york(hour, minute=0, day=TUESDAY):
    """A New York winter time, in UTC."""
    return datetime.combine(day, time(hour + 5, minute), UTC)


class World:
    """One account whose vendor closed yesterday at 100 for both funds."""

    def __init__(self, path):
        self.path = path
        self.now = new_york(11, 30)
        self.price = {"SPY": 100.0, "TLT": 100.0}
        self.previous_close = 100.0
        self.last_bar = new_york(10, 30)
        self.error = None
        self.broker = FakeBracketBroker()
        self.start()

    def start(self):
        self.db = OfficeDB(self.path)
        office = build_test_office(db=self.db, broker=self.broker, clock=self.now)
        office.data_cache = DataCache(self.db, {"prices_ohlcv": self.vendor}, clock=lambda: self.now)
        self.job = MarketShockJob(Runtime(office=office))

    def restart(self):
        self.db.close()
        self.start()

    def vendor(self, symbol, interval, start, end):
        if self.error:
            raise self.error

        def bar(ts, close):
            return {"ts": ts, "open": close, "high": close, "low": close, "close": close, "volume": 1, "source": "fake"}

        if interval == "1d":
            closed = [bar(datetime.combine(MONDAY, time(0), UTC), self.previous_close)] if self.previous_close else []
            return [bar(datetime(2026, 12, 4, tzinfo=UTC), 50.0), *closed]
        # The last hourly bar of Monday differs a little from the official close, as it does at Yahoo.
        return [bar(new_york(15, 30, MONDAY), 99.0), bar(self.last_bar, self.price[symbol])]

    def check(self, **prices):
        self.price.update(prices)
        self.job.run(self.now)

    def later(self, hours=1):
        self.now += timedelta(hours=hours)
        self.last_bar += timedelta(hours=hours)

    def alerts(self):
        rows = self.db.connection.execute(
            "SELECT agent, chat, reason, data_json FROM scheduled_tasks WHERE source = 'alert_market' ORDER BY id"
        )
        return [dict(r) | json.loads(r["data_json"]) for r in rows]

    def problems(self):
        return [i["text"] for i in self.db.list_inbox() if i["kind"] == "error"]


@pytest.fixture
def world(tmp_path):
    world = World(tmp_path / "office.db")
    yield world
    world.db.close()


@pytest.mark.parametrize(
    ("fund", "price", "wakes"),
    [
        ("SPY", 101.99, False), ("SPY", 102.0, True), ("SPY", 98.01, False), ("SPY", 98.0, True),
        ("TLT", 101.49, False), ("TLT", 101.5, True), ("TLT", 98.51, False), ("TLT", 98.5, True),
    ],
)
def test_wakes_only_the_market_analyst_from_the_threshold_up_or_down(world, fund, price, wakes):
    world.check(**{fund: price})
    assert [(a["agent"], a["chat"], a["fund"]) for a in world.alerts()] == (
        [("market_analyst", "Macro", fund)] if wakes else []
    )
    assert world.problems() == []


def test_once_a_day_then_again_only_if_the_move_doubles(world):
    counts = []
    for price in (97.9, 97.0, 103.0, 96.0, 90.0):
        world.check(SPY=price)
        counts.append(len(world.alerts()))
        world.later()
    assert counts == [1, 1, 1, 2, 2]


def test_a_doubled_move_at_first_sight_is_one_run(world):
    world.check(TLT=96.9)
    world.later()
    world.check(TLT=98.0)
    assert len(world.alerts()) == 1


def test_each_fund_has_its_own_limit(world):
    world.check(SPY=97.0, TLT=98.0)
    assert [a["fund"] for a in world.alerts()] == ["SPY", "TLT"]


def test_both_funds_at_the_same_check_are_one_analyst_run(world):
    world.check(SPY=97.0, TLT=98.0)
    office = world.job.runtime.office
    office.run_once(now=world.now)
    office._executor.shutdown(wait=True)

    (call,) = office.backend.calls
    assert call.agent.name == "market_analyst"
    assert "SPY -3.0%" in call.chat_context[-1].content and "TLT -2.0%" in call.chat_context[-1].content
    statuses = world.db.connection.execute("SELECT status FROM scheduled_tasks ORDER BY id").fetchall()
    assert [row["status"] for row in statuses] == ["delivered", "merged"]

    world.later()
    world.check()  # the merged task still counts: neither fund wakes the agent again today
    assert len(world.alerts()) == 2


def test_the_limit_survives_a_restart(world):
    world.check(SPY=97.5)
    world.restart()
    world.later()
    world.check(SPY=97.0)
    assert len(world.alerts()) == 1


def test_a_missing_previous_close_is_replaced_by_the_last_hourly_bar_of_that_day(world):
    world.previous_close = None  # Yahoo sometimes skips a day; the hourly bars of Monday end at 99
    world.check(SPY=97.0, TLT=97.0)
    assert [(a["fund"], a["move"]) for a in world.alerts()] == [("SPY", "-2.02%"), ("TLT", "-2.02%")]
    assert world.problems() == []


def test_a_price_that_stopped_moving_is_reported_and_wakes_nobody(world):
    world.now = new_york(13, 30)  # the last bar is still the 10:30 one
    world.check(SPY=90.0)
    assert world.alerts() == []
    assert len(world.problems()) == 2  # one per fund


def test_a_failing_vendor_is_reported_once_a_day_and_recovers(world):
    world.check()  # stores good bars: they must not be used later
    world.error = ConnectionError("vendor down")
    for _ in range(3):
        world.later()
        world.check(SPY=90.0)
    assert world.alerts() == []
    assert len(world.problems()) == 2 and all("vendor down" in text for text in world.problems())

    world.error = None
    world.later()
    world.check(SPY=90.0)
    assert len(world.alerts()) == 1


def test_a_holiday_is_not_a_problem(world):
    """No price of today, and the broker says the market is closed."""
    world.last_bar = new_york(14, 30, MONDAY)
    world.broker.market_open = False
    world.check(SPY=90.0)
    assert world.alerts() == [] and world.problems() == []


@pytest.mark.parametrize("now", [new_york(8), new_york(18), new_york(11, 30, date(2026, 12, 12))])
def test_nothing_is_asked_while_the_market_is_closed(world, now):
    world.now = now
    world.error = AssertionError("the vendor must not be called")
    world.check()
    assert world.alerts() == [] and world.problems() == []


def test_runs_every_hour_of_the_session_and_after_the_close(world):
    runs = []
    now = new_york(9, 31)
    world.job.run(now)
    for _ in range(8):
        now = world.job.next_run(now)
        runs.append(now)
        world.job.run(now)
    assert runs == [new_york(h, 30) for h in range(10, 16)] + [new_york(16), new_york(10, 30, date(2026, 12, 9))]


def test_the_job_is_registered(world):
    assert "alert_market" in [job.name for job in world.job.runtime.scheduler.jobs]
