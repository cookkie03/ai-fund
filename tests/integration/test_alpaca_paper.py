"""Explicit real-compatibility check: only three read requests."""

from decimal import Decimal

import pytest

from brokers.alpaca import AlpacaBroker
from brokers.models import OrderQuery


@pytest.mark.integration
def test_existing_paper_account_can_be_read():
    # from_env fails with a clear error if the test is requested without credentials.
    broker = AlpacaBroker.from_env()
    account = broker.get_account()
    positions = broker.get_positions()
    orders = broker.get_orders(OrderQuery(status="all", limit=10))

    assert account.id
    assert account.currency == "USD"
    assert isinstance(account.cash, Decimal)
    assert isinstance(positions, tuple)
    assert len(orders) <= 10
