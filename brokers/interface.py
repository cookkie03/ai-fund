"""Small contract, implementable also by future brokers or offline fakes."""

from typing import Protocol

from .models import Account, Order, OrderQuery, Position


# Q (Luca): why are there only "get" methods here and none to send orders?
# A: on purpose. Whoever receives a Broker can look at the account but cannot trade. Sending, changing
#    and cancelling orders is a separate contract, BracketBroker (execution/order_types.py), given only
#    to the order flow (after the Risk Gate) and to the trade manager that moves the stops.
class Broker(Protocol):
    """What the program can read from any broker account."""

    def get_account(self) -> Account:
        """Returns the normalized account.

        A read error remains an error: it does not equate to an empty account
        or a zero balance.
        """
        ...

    def get_positions(self) -> tuple[Position, ...]:
        """Returns the open positions observed by the broker.

        Short and non-equity assets remain in the result; the policy that
        decides which instruments are allowed belongs to the strategy, not
        to the adapter.
        """
        ...

    def get_orders(self, query: OrderQuery | None = None) -> tuple[Order, ...]:
        """Returns a limited window from the most recent.

        Order legs remain nested and broker errors are not turned into an
        empty sequence.
        """
        ...
