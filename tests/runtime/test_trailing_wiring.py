"""Trailing stops follow the broker's position prices through the portfolio sync."""

from __future__ import annotations

import json
from decimal import Decimal

from bootstrap import build_test_office
from execution.order_draft import OrderDraftInputs, build_order_draft
from execution.risk_gate import RiskGateContext
from runtime.events import EventBus, EventLog
from runtime.portfolio_handlers import sync_portfolio
from storage.office_db import OfficeDB
from tests.fakes.bracket_broker import FakeBracketBroker
from workflows.cycle import CycleRunner


class _Reader:
    def __init__(self) -> None:
        self.positions: list[dict] = []

    def get_account(self) -> dict:
        return {"equity": 100000.0, "cash": 50000.0}

    def get_positions(self) -> list[dict]:
        return list(self.positions)

    def get_orders(self, query=None) -> list:
        return []


class _FlakyStopBroker(FakeBracketBroker):
    def __init__(self) -> None:
        super().__init__()
        self.fail_next_modify = False

    def modify_stop(self, broker_order_id, stop):
        if self.fail_next_modify:
            self.fail_next_modify = False
            raise ConnectionError("broker unreachable")
        super().modify_stop(broker_order_id, stop)


def _open_trade(tmp_path, broker=None, atr: Decimal | None = Decimal("3.0")):
    db = OfficeDB(tmp_path / "office.db")
    broker = broker or FakeBracketBroker()
    reader = _Reader()
    event_log = EventLog(db=db, bus=EventBus())
    office = build_test_office(db=db, broker=broker, broker_reader=reader, event_log=event_log)
    draft = build_order_draft(OrderDraftInputs(
        symbol="MSFT", side="buy", current_price=Decimal("50.0"), atr=Decimal("3.0"),
        equity=Decimal("100000.0"), risk_fraction=Decimal("0.01"), k_entry=Decimal("0.5"),
        k_stop=Decimal("2.0"), k_tp=Decimal("3.0"),
    ))
    ctx = RiskGateContext(equity=Decimal("100000.0"), cash=Decimal("50000.0"), positions={},
                          sector_map={"MSFT": "Technology"}, open_positions_count=0)
    outcome = office.order_flow.process_accepted_order("MSFT", "accept", draft, ctx)
    assert outcome.is_submitted
    trade_id = office.trade_manager.record_entry_fill(
        order_id=outcome.order_id, fill_price=Decimal("50.0"), qty=Decimal("10"), atr=atr,
    )
    return db, office, broker, reader, event_log, trade_id, outcome.broker_order_id


def _price(reader: _Reader, price: float) -> None:
    reader.positions = [{"symbol": "MSFT", "quantity": 10.0, "current_price": price, "market_value": price * 10}]


def test_sync_moves_the_broker_stop_once_the_trail_activates(tmp_path):
    db, office, broker, reader, log, trade_id, broker_id = _open_trade(tmp_path)

    _price(reader, 52.0)  # below activation (entry + 1.5 x ATR = 54.5): stop stays
    sync_portfolio(office, log, "test")
    assert broker.modified_stops == []

    _price(reader, 58.0)  # active: stop = max(entry, 58 - 1 x ATR) = 55
    sync_portfolio(office, log, "test")
    assert broker.modified_stops == [(broker_id, Decimal("55.0"))]
    assert db.get_trade(trade_id)["stop_price"] == 55.0

    _price(reader, 56.0)  # price falls: the stop never moves down
    sync_portfolio(office, log, "test")
    assert len(broker.modified_stops) == 1


def test_no_trailing_on_a_trade_whose_levels_are_placeholders(tmp_path):
    db, office, broker, reader, log, trade_id, _ = _open_trade(tmp_path, atr=None)
    # The draft held the real ATR; make it unreadable so the trade falls back to placeholders.
    db.connection.execute("UPDATE orders SET draft_json = '{broken'")
    office.trade_manager._trailing_states.clear()
    db.connection.execute("UPDATE trades SET events_json = ? WHERE id = ?", (
        json.dumps([{**json.loads(db.get_trade(trade_id)["events_json"])[0], "stop_source": "fallback", "atr_source": "fallback"}]),
        trade_id,
    ))

    _price(reader, 80.0)
    sync_portfolio(office, log, "test")
    assert broker.modified_stops == []


def test_a_failed_broker_modify_changes_nothing_and_is_retried(tmp_path):
    broker = _FlakyStopBroker()
    db, office, broker, reader, log, trade_id, broker_id = _open_trade(tmp_path, broker=broker)
    stop_before = db.get_trade(trade_id)["stop_price"]

    broker.fail_next_modify = True
    _price(reader, 58.0)
    sync_portfolio(office, log, "test")
    assert db.get_trade(trade_id)["stop_price"] == stop_before
    assert office.trade_manager.get_trailing_state("MSFT").stop == Decimal(str(stop_before))
    events = [e["event"] for e in db.list_order_events(db.get_trade(trade_id)["entry_order_id"])]
    assert "modify_stop_failed" in events

    sync_portfolio(office, log, "test")  # same price, broker back: the move is retried
    assert broker.modified_stops == [(broker_id, Decimal("55.0"))]
    assert db.get_trade(trade_id)["stop_price"] == 55.0


class _MarketData:
    """Thirty daily bars at 50, all with the same range, which is then the ATR."""

    def __init__(self, atr: float) -> None:
        self.atr = atr

    def quote(self, symbol):
        return {"symbol": symbol, "price": 50.0}

    def ohlcv(self, symbol, interval="1d", limit=100):
        return [{"o": 50.0, "h": 50.0 + self.atr / 2, "l": 50.0 - self.atr / 2, "c": 50.0, "v": 1000.0}] * 30

    def earnings_dates(self, symbol):
        return []


def _buy_through_the_cycle(tmp_path, atr: float, fill_price: str):
    """Proposal, draft, cycle, order and fill: nobody passes the ATR by hand, as in production."""
    db = OfficeDB(tmp_path / "office.db")
    broker, reader = FakeBracketBroker(), _Reader()
    log = EventLog(db=db, bus=EventBus())
    office = build_test_office(
        db=db, broker=broker, broker_reader=reader, event_log=log, market_data=_MarketData(atr),
    )
    env = office.get_env()
    db.set_ticker_state("MSFT", {"decision": {"action": "buy"}, "coefficients": {"k_entry": 0, "risk_fraction": 0.001}})
    runner = CycleRunner(
        db=db, backend=office.backend, env=env, order_flow=office.order_flow, clock=office.clock,
        settings=office.settings, registry=None, ticker="MSFT", cycle_id=0,
    )
    outcome = runner._process_order_flow("buy", env.current_draft("MSFT"))
    assert outcome.status == "submitted", outcome.reasons
    broker.fill_order(outcome.broker_order_id, Decimal(fill_price))
    return db, office, broker, reader, log, outcome.broker_order_id


def test_the_stop_trails_on_a_trade_opened_through_the_whole_path(tmp_path):
    db, office, broker, reader, log, broker_id = _buy_through_the_cycle(tmp_path, atr=3.0, fill_price="50")

    _price(reader, 58.0)  # activation: entry 50 + 1.5 x ATR = 54.5; stop = 58 - 1 x ATR = 55
    sync_portfolio(office, log, "test")

    assert broker.modified_stops == [(broker_id, Decimal("55.0"))]


def test_a_real_atr_and_fill_price_give_a_stop_in_cents(tmp_path):
    """The broker refuses fractions of a cent; the database, the cockpit and the broker hold the same number."""
    db, office, broker, reader, log, broker_id = _buy_through_the_cycle(tmp_path, atr=1.23742, fill_price="49.98765")

    _price(reader, 51.8791)  # just active: 51.8791 - ATR is 50.64168
    sync_portfolio(office, log, "test")
    _price(reader, 51.8802)  # 50.64278: the same cent, no new request
    sync_portfolio(office, log, "test")
    _price(reader, 51.8899)  # 50.65248
    sync_portfolio(office, log, "test")

    assert broker.modified_stops == [(broker_id, Decimal("50.64")), (broker_id, Decimal("50.65"))]
    assert db.connection.execute("SELECT stop_price FROM trades").fetchone()[0] == 50.65


def test_a_stop_that_keeps_failing_is_reported_once(tmp_path, monkeypatch):
    db, office, broker, reader, log, _ = _buy_through_the_cycle(tmp_path, atr=3.0, fill_price="50")
    move = broker.modify_stop

    def refuse(broker_order_id, stop):
        raise ConnectionError("broker unreachable")

    def failures():
        return [row["detail_json"] for row in db.connection.execute(
            "SELECT detail_json FROM order_events WHERE event = 'modify_stop_failed' ORDER BY id")]

    def messages():
        return [item["text"] for item in db.list_inbox() if item["kind"] == "stop_not_moved"]

    monkeypatch.setattr(broker, "modify_stop", refuse)
    _price(reader, 58.0)
    sync_portfolio(office, log, "test")
    assert (len(failures()), messages()) == (1, [])  # a single failure is only a delay of one sync

    sync_portfolio(office, log, "test")
    sync_portfolio(office, log, "test")
    assert (len(failures()), len(messages())) == (1, 1)
    assert "MSFT" in messages()[0] and "55" in messages()[0]

    _price(reader, 59.0)  # another stop: a new event, no new message
    sync_portfolio(office, log, "test")
    assert (len(failures()), len(messages())) == (2, 1)

    monkeypatch.setattr(broker, "modify_stop", move)
    sync_portfolio(office, log, "test")
    monkeypatch.setattr(broker, "modify_stop", refuse)
    _price(reader, 60.0)
    sync_portfolio(office, log, "test")
    sync_portfolio(office, log, "test")
    assert (len(failures()), len(messages())) == (3, 2)  # it had worked in between


def test_a_restart_says_once_that_an_old_trade_does_not_trail(tmp_path, caplog):
    db, _, broker, reader, log, _, _ = _open_trade(tmp_path, atr=None)
    db.connection.execute("UPDATE orders SET draft_json = json_remove(draft_json, '$.atr')")
    db.connection.execute(
        "UPDATE trades SET events_json = json_set(events_json, '$[0].atr_source', 'fallback')"
    )
    office = build_test_office(db=db, broker=broker, broker_reader=reader, event_log=log)

    _price(reader, 80.0)
    sync_portfolio(office, log, "test")
    sync_portfolio(office, log, "test")

    assert broker.modified_stops == []
    assert len([r for r in caplog.records if "never trails" in r.getMessage() and "MSFT" in r.getMessage()]) == 1
