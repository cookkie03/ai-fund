"""The economic calendar: each vendor's parser, the merge, and what the database keeps."""

import json
from datetime import UTC, date, datetime

import httpx
import pytest

from data.cache import DataCache
from data.economic_calendar import EconomicEvent, merge_events
from data.openbb_gateway import OpenBBGatewayError
from data.providers import calendar_vendors
from data.providers.calendar_vendors import (
    fetch_economic_calendar,
    from_bea,
    from_federal_reserve,
    from_fred,
    from_nasdaq,
    from_openbb,
)
from data.vendor_times import to_utc
from storage.migrations import MIGRATIONS
from storage.office_db import OfficeDB

US = "United States"
START, END = date(2026, 12, 23), date(2026, 12, 30)
CPI_TIME = datetime(2027, 1, 13, 13, 30, tzinfo=UTC)
NOW = datetime(2026, 12, 23, 12, tzinfo=UTC)


@pytest.fixture
def db(tmp_path):
    with OfficeDB(tmp_path / "office.db") as office_db:
        yield office_db


BEA_ANSWER = {
    "Gross Domestic Product": {"release_dates": ["2026-12-23T13:30:00+00:00", "2027-01-28T13:30:00+00:00", "2027-02-25T13:30:00+00:00"]},
    "Personal Income and Outlays": {"release_dates": ["2027-01-28T13:30:00+00:00"]},
    "U.S. International Trade in Goods and Services": {"release_dates": []},
    "file_last_updated": "2026-12-10T11:53:17",
}
FED_ANSWER = {"events": [
    {"title": "FOMC Minutes", "time": "2:00 p.m.", "month": "2026-12", "days": "30", "type": "FOMC"},
    {"title": "Speech", "time": "11:00 a.m.", "month": "2026-12", "days": "28", "type": "Speeches"},
    {},
]}


class FakeGateway:
    """Answers with the records of a vendor, or raises the error stored for it."""

    def __init__(self, answers):
        self.answers = answers

    def run(self, route, vendor, **params):
        answer = self.answers[params.get("release_id", vendor)]
        if isinstance(answer, Exception):
            raise answer
        return answer


def test_openbb_vendors_give_figures_and_one_spelling_of_the_country():
    gateway = FakeGateway({"tradingeconomics": [
        {"event": "CPI YoY", "date": CPI_TIME, "country": "united_states", "importance": "High", "forecast": "3.1%", "previous": 3.0},
        {"event": None, "date": CPI_TIME},
    ]})
    assert from_openbb("tradingeconomics", gateway, START, END) == [
        EconomicEvent(CPI_TIME, "CPI YoY", "openbb:tradingeconomics", US, "high", None, 3.1, 3.0)
    ]


def test_nasdaq_times_are_new_york_time_one_day_late():
    # Real case: GDP came out on 23 December 2026 at 13:30 UTC (BEA); Nasdaq through OpenBB said 24 December 08:30.
    gateway = FakeGateway({"nasdaq": [
        {"event": "GDP Price Index", "date": to_utc(datetime(2026, 12, 24, 8, 30), "nasdaq", "economy.calendar"), "country": US},
        {"event": "CPI", "date": to_utc(datetime(2026, 7, 15, 8, 30), "nasdaq", "economy.calendar"), "country": US},
    ]})
    assert [e.ts for e in from_nasdaq(gateway, START, END)] == [
        datetime(2026, 12, 23, 13, 30, tzinfo=UTC), datetime(2026, 7, 14, 12, 30, tzinfo=UTC),
    ]


def test_migration_drops_wrong_nasdaq_times_and_their_alerts(db):
    for source in ("openbb:nasdaq", "bea"):
        db.insert_calendar_event(kind="macro", ts="2026-12-24T08:30:00+00:00", title=source, source=source)
    for source in ("alert_calendar", "alert_price"):
        db.enqueue_scheduled_task(agent="market_analyst", chat="Macro", when_ts="2026-12-24T08:00:00Z", source=source, reason="r")
    sql = next(sql for version, _, sql in MIGRATIONS if version == 19)
    for statement in filter(str.strip, sql.split(";")):
        db.connection.execute(statement)
    assert [r["source"] for r in db.connection.execute("SELECT source FROM calendar_events")] == ["bea"]
    status = {r["source"]: r["status"] for r in db.connection.execute("SELECT source, status FROM scheduled_tasks")}
    assert status == {"alert_calendar": "cancelled", "alert_price": "pending"}


def test_fred_without_a_planned_date_is_not_a_failure():
    empty = OpenBBGatewayError("[Error] -> The requested returned no data. Check the parameters and try again.")
    gateway = FakeGateway({10: [{"date": CPI_TIME, "event": "Consumer Price Index"}], 50: empty, 46: empty, 9: OpenBBGatewayError("timeout")})
    assert from_fred(gateway, START, END) == [EconomicEvent(CPI_TIME, "CPI", "openbb:fred", US)]


def test_fred_down_is_a_failure():
    down = OpenBBGatewayError("FRED request failed (TimeoutError).")
    with pytest.raises(OpenBBGatewayError):
        from_fred(FakeGateway({10: down, 50: down, 46: down, 9: down}), START, END)


def test_bea_and_fed_dates_are_utc_and_look_further_ahead(monkeypatch):
    monkeypatch.setattr(calendar_vendors, "_download_json", lambda url: BEA_ANSWER if "bea" in url else FED_ANSWER)
    gdp = [e.ts for e in from_bea(None, START, END) if e.title == "GDP"]
    assert gdp == [datetime(2026, 12, 23, 13, 30, tzinfo=UTC), datetime(2027, 1, 28, 13, 30, tzinfo=UTC)]
    assert from_federal_reserve(None, START, END) == [
        EconomicEvent(datetime(2026, 12, 30, 19, tzinfo=UTC), "FOMC Minutes", "federal_reserve", US)
    ]


def test_the_same_release_appears_once_with_its_figures():
    detailed = EconomicEvent(CPI_TIME, "CPI (YoY)", "openbb:nasdaq", US, forecast=3.1)
    elsewhere = EconomicEvent(CPI_TIME, "CPI (YoY)", "openbb:nasdaq", "Germany")
    official = EconomicEvent(CPI_TIME, "CPI", "openbb:fred", US)
    assert merge_events([official, detailed, elsewhere]) == [detailed, elsewhere]
    assert merge_events([official]) == [official]


@pytest.mark.parametrize(("official", "vendor_title"), [
    ("Nonfarm Payrolls and Unemployment Rate", "Non-Farm Payrolls"),
    ("GDP", "Gross Domestic Product QoQ"),
    ("PCE (Personal Income and Outlays)", "Core PCE Price Index (MoM)"),
])
def test_the_same_release_is_recognised_under_other_names(official, vendor_title):
    detailed = EconomicEvent(CPI_TIME, vendor_title, "openbb:nasdaq", US)
    assert merge_events([EconomicEvent(CPI_TIME, official, "bea", US), detailed]) == [detailed]


def test_a_vendor_that_fails_does_not_stop_the_others(monkeypatch, caplog):
    monkeypatch.setattr(calendar_vendors, "_download_json", lambda url: BEA_ANSWER)
    gateway = FakeGateway({"nasdaq": OpenBBGatewayError("403")})
    events = fetch_economic_calendar(["nasdaq", "bea"], gateway, START, END)
    assert {e.source for e in events} == {"bea"}
    assert "nasdaq" in caplog.text


def test_no_event_and_a_failure_is_an_error_not_an_empty_calendar(monkeypatch):
    def refuse(url):
        raise httpx.ConnectError("down")

    monkeypatch.setattr(calendar_vendors, "_download_json", refuse)
    with pytest.raises(RuntimeError, match="nasdaq.*bea"):
        fetch_economic_calendar(["nasdaq", "bea"], FakeGateway({"nasdaq": OpenBBGatewayError("403")}), START, END)
    with pytest.raises(RuntimeError, match="unknown calendar vendor"):
        fetch_economic_calendar(["typo"], FakeGateway({}), START, END)


def row(title, ts, source, **fields):
    return {"kind": "macro", "title": title, "ts": ts, "source": source, "country": US, **fields}


@pytest.mark.parametrize("second_answer", [
    pytest.param([row("CPI", "2027-01-20T13:30:00+00:00", "openbb:fred")], id="the release moved"),
    pytest.param([row("CPI (YoY)", "2027-01-13T13:30:00+00:00", "openbb:nasdaq", forecast=3.1)], id="another vendor has the figures"),
])
def test_an_official_date_is_replaced_not_duplicated(db, second_answer):
    first = [row("CPI", "2027-01-13T13:30:00+00:00", "openbb:fred"), row("GDP", "2027-01-28T13:30:00+00:00", "bea")]
    answers = iter([first, second_answer])
    cache = DataCache(db, {"econ_calendar": lambda: next(answers)}, clock=lambda: NOW)
    cache.get("econ_calendar")
    cache.get("econ_calendar", force=True)
    expected = sorted([(second_answer[0]["title"], second_answer[0]["ts"]), ("GDP", "2027-01-28T13:30:00+00:00")])
    for table, title, ts in (("econ_calendar", "event_name", "event_ts"), ("calendar_events", "title", "ts")):
        stored = db.connection.execute(f"SELECT {title}, {ts} FROM {table}").fetchall()
        assert sorted(tuple(r) for r in stored) == expected, table


def test_the_fed_file_with_a_byte_order_mark_is_read(monkeypatch):
    answer = httpx.Response(200, content=b"\xef\xbb\xbf" + json.dumps(FED_ANSWER).encode(), request=httpx.Request("GET", "https://x"))
    monkeypatch.setattr(httpx, "get", lambda url, timeout: answer)
    assert calendar_vendors._download_json("https://x") == FED_ANSWER
