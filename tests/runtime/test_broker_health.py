"""Runtime health asks the broker reader: the adapter that sends orders cannot read the account."""

from types import SimpleNamespace

from runtime.reads.health import _check_broker


def test_a_working_broker_is_reported_as_up():
    reader = SimpleNamespace(get_account=lambda: {"equity": 1000.0})
    office = SimpleNamespace(broker_reader=reader, order_flow=SimpleNamespace(broker=object()))
    assert _check_broker(office) == {"ok": True, "detail": "Equity: 1000.0"}


def test_a_broker_that_does_not_answer_is_reported_as_down():
    def unreachable():
        raise ConnectionError("Broker unreachable")

    office = SimpleNamespace(broker_reader=SimpleNamespace(get_account=unreachable))
    assert _check_broker(office) == {"ok": False, "detail": "Broker unreachable"}
