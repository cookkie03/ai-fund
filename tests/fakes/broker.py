"""Empty deterministic account: useful for developing without credentials or network."""

from dataclasses import dataclass

from brokers.models import Account, Order, OrderQuery, Position


@dataclass(frozen=True)
class EmptyBroker:
    account: Account

    def get_account(self) -> Account:
        return self.account

    def get_positions(self) -> tuple[Position, ...]:
        return ()

    def get_orders(self, query: OrderQuery | None = None) -> tuple[Order, ...]:
        return ()
