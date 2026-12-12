"""AlpacaBracketAdapter modifies stop/take-profit legs, never the entry limit."""

from decimal import Decimal
from types import SimpleNamespace

import pytest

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


def test_reconciliation_requests_nested_bracket_legs():
    client = _Client()
    assert AlpacaBracketAdapter(client).get_order("parent") is client.parent
    assert client.order_filter is not None and client.order_filter.nested


def test_modify_stop_targets_stop_leg():
    client = _Client()
    AlpacaBracketAdapter(client).modify_stop("parent", Decimal("320.42"))
    assert client.replaced[0][0] == "sl-leg"
    assert client.replaced[0][1].stop_price == 320.42


def test_modify_take_profit_targets_limit_leg():
    client = _Client()
    AlpacaBracketAdapter(client).modify_take_profit("parent", Decimal("394.36"))
    assert client.replaced[0][0] == "tp-leg"
    assert client.replaced[0][1].limit_price == 394.36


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
