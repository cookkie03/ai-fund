"""Small contract, implementable also by future brokers or offline fakes."""

from typing import Protocol

from .models import Account, Order, OrderQuery, Position


class Broker(Protocol):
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
# Perché qui ci sono solo delle istruzioni get e non delle istruzioni per mandare, per esempio gli ordini? Non so, magari mi sto prendendo il senso di questo file. 