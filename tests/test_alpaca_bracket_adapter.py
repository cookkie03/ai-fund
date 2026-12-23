"""AlpacaBracketAdapter modifies stop/take-profit legs, never the entry limit."""

from decimal import Decimal
from types import SimpleNamespace

import pytest
from requests.adapters import HTTPAdapter
from requests.exceptions import ConnectionError

from brokers.alpaca import alpaca_client
from execution.broker_adapters import AlpacaBracketAdapter


class _Client:
    def __init__(self):
        self.replaced: list[tuple[str, object]] = []
        self.parent = SimpleNamespace(
            id="parent",
            legs=[
                SimpleNamespace(id="tp-leg", order_type="limit"),
                SimpleNamespace(id="sl-leg", order_type="stop"),
            ],
        )

    def get_order_by_id(self, order_id, filter=None):
        self.order_filter = filter
        return self.parent

    def replace_order_by_id(self, order_id, request):
        self.replaced.append((order_id, request))
        return SimpleNamespace(id=f"{order_id}-moved")


def test_reconciliation_requests_nested_bracket_legs():
    client = _Client()
    assert AlpacaBracketAdapter(client).get_order("parent") is client.parent
    assert client.order_filter is not None and client.order_filter.nested


def test_entry_bracket_stays_valid_until_cancelled():
    sent = []
    client = SimpleNamespace(submit_order=lambda req: sent.append(req) or SimpleNamespace(id="b-1"))
    AlpacaBracketAdapter(client).submit_bracket(
        "c-1", "AAPL", "buy", Decimal(10), Decimal(150), Decimal(170), Decimal(140)
    )
    assert sent[0].time_in_force.value == "gtc"


@pytest.mark.parametrize(
    ("status", "protected"),
    [("held", 10), ("new", 10), ("filled", 10), ("expired", 0), ("canceled", 0)],
)
def test_live_stop_quantity_reads_the_stop_leg(status, protected):
    client = _Client()
    client.parent.legs[1].status = SimpleNamespace(value=status)
    client.parent.legs[1].qty = "10"
    assert AlpacaBracketAdapter(client).live_stop_quantity("parent") == protected


def test_live_stop_quantity_is_zero_without_a_stop_leg():
    client = _Client()
    client.parent.legs = []
    assert AlpacaBracketAdapter(client).live_stop_quantity("parent") == 0


def test_after_a_partial_close_the_take_profit_is_the_oco_order_itself():
    """An OCO has no take-profit leg: its parent is the take profit, and the stop is its only leg."""
    client = _Client()
    client.parent.order_class = SimpleNamespace(value="oco")
    client.parent.legs = client.parent.legs[1:]
    AlpacaBracketAdapter(client).modify_take_profit("parent", Decimal("390"))
    AlpacaBracketAdapter(client).modify_stop("parent", Decimal("320"))
    assert [order_id for order_id, _ in client.replaced] == ["parent", "sl-leg"]


def test_modify_stop_targets_stop_leg():
    client = _Client()
    AlpacaBracketAdapter(client).modify_stop("parent", Decimal("320.42"))
    assert client.replaced[0][0] == "sl-leg"
    assert client.order_filter is not None and client.order_filter.nested
    assert client.replaced[0][1].stop_price == 320.42


def test_modify_take_profit_targets_limit_leg():
    client = _Client()
    assert AlpacaBracketAdapter(client).modify_take_profit("parent", Decimal("394.36")) == "tp-leg-moved"
    assert client.replaced[0][0] == "tp-leg"
    assert client.replaced[0][1].limit_price == 394.36


def test_a_leg_already_moved_is_followed_to_its_live_order():
    client = _Client()
    moved = SimpleNamespace(id="tp-leg-2", order_type="limit", replaced_by=None)
    client.parent.legs[0].replaced_by = "tp-leg-2"
    client.get_order_by_id = lambda order_id, filter=None: moved if order_id == "tp-leg-2" else client.parent

    AlpacaBracketAdapter(client).modify_take_profit("parent", Decimal("390"))

    assert client.replaced[0][0] == "tp-leg-2"


def test_a_stop_moved_many_times_costs_one_read_each_time():
    """Without memory every move would walk all the earlier ones, up to the broker's request limit."""
    orders = {"parent": _Client().parent}
    orders["parent"].legs[1].replaced_by = None
    orders["sl-leg"] = orders["parent"].legs[1]
    reads = []

    def get_order_by_id(order_id, filter=None):
        reads.append(order_id)
        return orders[order_id]

    def replace_order_by_id(order_id, request):
        new = SimpleNamespace(id=f"stop-{len(orders)}", order_type="stop", replaced_by=None, status="new", qty="10")
        orders[order_id].replaced_by = new.id
        orders[new.id] = new
        return new

    adapter = AlpacaBracketAdapter(
        SimpleNamespace(get_order_by_id=get_order_by_id, replace_order_by_id=replace_order_by_id)
    )
    for price in range(5):
        adapter.modify_stop("parent", Decimal(100 + price))
    assert adapter.live_stop_quantity("parent") == 10
    assert len(reads) == 6
    # A restart forgets the ids and follows the moves once.
    assert AlpacaBracketAdapter(adapter._client).live_stop_quantity("parent") == 10


def test_missing_leg_raises():
    client = _Client()
    client.parent.legs = []
    with pytest.raises(RuntimeError):
        AlpacaBracketAdapter(client).modify_stop("parent", Decimal("1"))


class _ApiError(Exception):
    def __init__(self, status_code: int, message: str = "api error") -> None:
        super().__init__(message)
        self.status_code = status_code


class _FailingClient:
    """Every read raises the configured error."""

    def __init__(self, error: Exception) -> None:
        self.error = error

    def get_order_by_client_id(self, client_order_id):
        raise self.error

    def get_order_by_id(self, order_id, filter=None):
        raise self.error

    def get_orders(self, req):
        raise self.error


def test_order_lookups_return_none_only_when_the_broker_says_not_found():
    adapter = AlpacaBracketAdapter(_FailingClient(_ApiError(404, "order not found")))
    assert adapter.find_by_client_id("c-1") is None
    assert adapter.get_order("b-1") is None


@pytest.mark.parametrize("error", [ConnectionError("network down"), _ApiError(500, "server error")])
def test_order_lookup_errors_are_raised_not_read_as_missing(error):
    adapter = AlpacaBracketAdapter(_FailingClient(error))
    with pytest.raises(type(error)):
        adapter.find_by_client_id("c-1")
    with pytest.raises(type(error)):
        adapter.get_order("b-1")
    with pytest.raises(type(error)):
        adapter.get_open_orders("AAPL")


class _ExitClient(_Client):
    """Leg cancels fail with the configured error; records submitted exit orders."""

    def __init__(self, cancel_error: Exception) -> None:
        super().__init__()
        self.cancel_error = cancel_error
        self.submitted: list[object] = []

    def cancel_order_by_id(self, order_id):
        raise self.cancel_error

    def submit_order(self, req):
        self.submitted.append(req)
        return SimpleNamespace(id="exit-1")


def _close(adapter):
    return adapter.close_position(
        client_order_id="c-exit", symbol="AAPL", qty=Decimal("10"), order_type="market",
        limit_price=None, bracket_order_id="parent", residual_qty=Decimal("0"),
        residual_stop=None, residual_target=None,
    )


def test_exit_goes_out_when_the_legs_are_already_gone():
    client = _ExitClient(_ApiError(422, "order is not cancelable"))
    assert _close(AlpacaBracketAdapter(client)).broker_order_id == "exit-1"
    assert len(client.submitted) == 1


def test_exit_is_not_sent_while_a_leg_may_still_be_live():
    client = _ExitClient(ConnectionError("network down"))
    with pytest.raises(ConnectionError):
        _close(AlpacaBracketAdapter(client))
    assert client.submitted == []


def test_market_clock_error_fails_closed():
    class _ClockDown:
        def get_clock(self):
            raise ConnectionError("network down")

    with pytest.raises(ConnectionError):
        AlpacaBracketAdapter(_ClockDown()).is_market_open()


def test_a_connection_error_does_not_name_the_broker_address(monkeypatch, caplog):
    """Agents read this text in their chats: it must not tell them which account is used."""

    def unreachable(self, *args, **kwargs):
        raise ConnectionError("HTTPSConnectionPool(host='secret-broker.example', port=443): Max retries exceeded")

    monkeypatch.setattr(HTTPAdapter, "send", unreachable)
    adapter = AlpacaBracketAdapter(alpaca_client("key", "secret", "https://secret-broker.example"))
    # Same type as before: the order flow must still read it as "outcome unknown", not as a refusal.
    with pytest.raises(ConnectionError) as error:
        adapter.cancel("61e69015-8549-4bfd-b9c3-01e75843f47d")
    assert str(error.value) == "Broker unreachable (ConnectionError)"
    assert "secret-broker" in caplog.text  # the full error stays in the log
