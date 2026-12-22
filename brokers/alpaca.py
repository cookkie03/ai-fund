"""Read-only Alpaca adapter; the SDK stays confined to this file."""

import json
import logging
import os
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any, TypeVar, cast

from alpaca.common.enums import Sort
from alpaca.common.exceptions import APIError
from alpaca.trading.client import TradingClient
from alpaca.trading.enums import QueryOrderStatus
from alpaca.trading.models import Order as AlpacaOrder
from alpaca.trading.models import Position as AlpacaPosition
from alpaca.trading.models import TradeAccount
from alpaca.trading.requests import GetOrdersRequest
from requests import Response
from requests.adapters import HTTPAdapter
from requests.exceptions import JSONDecodeError, RequestException

from .models import Account, BrokerError, ErrorKind, Order, OrderQuery, Position

logger = logging.getLogger(__name__)


def alpaca_client(api_key: str, secret_key: str, trading_url: str) -> TradingClient:
    """The Alpaca SDK client for one account; a call that gets no answer fails instead of hanging."""
    # The SDK adds /v2 to the address by itself.
    client = TradingClient(api_key, secret_key, url_override=trading_url.rstrip("/").removesuffix("/v2"))
    # alpaca-py has no public timeout option: this private detail stays inside the adapter.
    client._session.mount("https://", _ReadTimeoutAdapter())
    return client


def get_alpaca_credentials(env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Reads Alpaca credentials centrally.

    It assumes nothing about the account type: the endpoint configured via
    ``ALPACA_TRADING_URL`` identifies the account to operate on.
    """
    # Q (Luca): should the keys not come from the database? Is this function still useful?
    # A: they do come from the database. storage/account_env.py reads the keys of the account you set up
    #    in the browser, decrypts them and puts them in this ``env`` dictionary. No file is needed; the
    #    process environment is only the fallback for commands run by hand.
    env_map = os.environ if env is None else env
    api_key = env_map.get("ALPACA_API_KEY") or env_map.get("APCA_API_KEY_ID") or ""
    secret_key = env_map.get("ALPACA_SECRET_KEY") or env_map.get("APCA_API_SECRET_KEY") or ""
    trading_url = (env_map.get("ALPACA_TRADING_URL") or "").strip()
    return {
        "api_key": api_key.strip(),
        "secret_key": secret_key.strip(),
        "trading_url": trading_url,
        "configured": bool(api_key.strip() and secret_key.strip()),
    }


class AlpacaBroker:
    """Receives the client so transport can be replaced in tests.

    The explicitly injected client remains the caller's responsibility.
    No method writes to the account.
    """

    def __init__(self, client: TradingClient) -> None:
        self._client = client

    @classmethod
    def from_credentials(
        cls,
        api_key: str,
        secret_key: str,
        trading_url: str,
    ) -> "AlpacaBroker":
        """Creates an Alpaca client for the configured endpoint.

        No fallback and no account type deduction from the URL:
        the endpoint (together with credentials) identifies the account to
        operate on.
        """
        if not api_key.strip() or not secret_key.strip():
            raise ValueError("Both Alpaca credentials are required")
        if not trading_url or not trading_url.strip():
            raise ValueError("Alpaca trading URL is required")
        return cls(alpaca_client(api_key, secret_key, trading_url))

    @classmethod
    def from_env(cls) -> "AlpacaBroker":
        """Reads ALPACA_API_KEY, ALPACA_SECRET_KEY and ALPACA_TRADING_URL
        from the environment, without printing them."""
        for name in ("ALPACA_API_KEY", "ALPACA_SECRET_KEY", "ALPACA_TRADING_URL"):
            if not os.environ.get(name, "").strip():
                raise ValueError(f"Missing Alpaca configuration: {name}")
        return cls.from_credentials(
            os.environ["ALPACA_API_KEY"],
            os.environ["ALPACA_SECRET_KEY"],
            os.environ["ALPACA_TRADING_URL"],
        )

    def get_account(self) -> Account:
        """The account balances, translated from Alpaca's answer."""
        with _translate_errors():
            account = cast(TradeAccount, self._client.get_account())
            return Account(
                id=str(account.id),
                status=account.status.value,
                currency=_required(account.currency),
                cash=_decimal(account.cash),
                equity=_decimal(account.equity),
                buying_power=_decimal(account.buying_power),
                trading_blocked=_required(account.trading_blocked),
            )

    def get_positions(self) -> tuple[Position, ...]:
        """The open positions, translated from Alpaca's answer."""
        with _translate_errors():
            positions = cast(list[AlpacaPosition], self._client.get_all_positions())
            return tuple(
                Position(
                    symbol=p.symbol,
                    asset_class=p.asset_class.value,
                    side=p.side.value,
                    quantity=_decimal(p.qty),
                    quantity_available=_optional_decimal(p.qty_available),
                    average_entry_price=_decimal(p.avg_entry_price),
                    current_price=_optional_decimal(p.current_price),
                    market_value=_optional_decimal(p.market_value),
                    unrealized_profit_loss=_optional_decimal(p.unrealized_pl),
                )
                for p in positions
            )

    def get_orders(self, query: OrderQuery | None = None) -> tuple[Order, ...]:
        """Returns a limited window, ordered by decreasing submission.

        Legs remain nested to preserve complex order semantics; the method
        does not promise a complete history.
        """
        query = query or OrderQuery()
        request = GetOrdersRequest(
            status=QueryOrderStatus(query.status),
            limit=query.limit,
            symbols=list(query.symbols) or None,
            after=query.after,
            until=query.until,
            nested=True,
            direction=Sort.DESC,
        )
        with _translate_errors():
            orders = cast(list[AlpacaOrder], self._client.get_orders(filter=request))
            return tuple(_order(order) for order in orders)


class _ReadTimeoutAdapter(HTTPAdapter):
    """Connect/read timeout per request, not the whole cycle deadline."""

    def send(self, *args: Any, **kwargs: Any) -> Response:
        if kwargs.get("timeout") is None:
            kwargs["timeout"] = (5.0, 30.0)
        try:
            return super().send(*args, **kwargs)
        except RequestException as exc:
            # The original text names the broker address, and agents read it in their chats.
            # The type stays the same: it says whether the outcome of an order is unknown.
            logger.warning("Broker connection failed: %s", exc)
            raise type(exc)(f"The broker did not answer ({type(exc).__name__})") from None


def _order(order: AlpacaOrder) -> Order:
    """Translates one Alpaca order, with its stop and take-profit legs, into the project's Order."""
    return Order(
        id=str(order.id),
        client_order_id=order.client_order_id,
        symbol=order.symbol,
        asset_class=order.asset_class.value if order.asset_class else None,
        side=order.side.value if order.side else None,
        order_type=order.type.value if order.type else None,
        status=order.status.value,
        quantity=_optional_decimal(order.qty),
        notional=_optional_decimal(order.notional),
        filled_quantity=_decimal(order.filled_qty),
        limit_price=_optional_decimal(order.limit_price),
        stop_price=_optional_decimal(order.stop_price),
        average_fill_price=_optional_decimal(order.filled_avg_price),
        submitted_at=_utc(order.submitted_at),
        filled_at=_utc(order.filled_at),
        legs=tuple(_order(leg) for leg in order.legs or ()),
    )


# Q (Luca): is this adapter only overhead?
# A: no. It is the one place that knows how Alpaca writes an order. Alpaca sends quantities as text and
#    its own types; here they become exact Decimal numbers, UTC times and our Order, so the code that
#    receives them does not need to know Alpaca. A second broker gets its own file like this one.
#    _order explained line by line: wiki/artifacts/audit-codice/config-brokers-analysis.md

T = TypeVar("T")


def _required(value: T | None) -> T:
    """The value, or an error when Alpaca left out a field we cannot do without."""
    if value is None:
        raise ValueError("Missing required broker field")
    return value


def _decimal(value: str | float | None) -> Decimal:
    """An exact amount: ``_decimal("10.50")`` is ``Decimal("10.50")``."""
    result = Decimal(str(_required(value)))
    if not result.is_finite():
        raise ValueError("Non-finite broker amount")
    return result


def _optional_decimal(value: str | float | None) -> Decimal | None:
    """Like ``_decimal``, for fields that may be missing (a market order has no limit price)."""
    return None if value is None else _decimal(value)


def _utc(value: datetime | None) -> datetime | None:
    """The same instant in UTC; a time without a timezone is refused because it is ambiguous."""
    if value is None:
        return None
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("Broker timestamp has no timezone")
    return value.astimezone(UTC)


@contextmanager
def _translate_errors() -> Iterator[None]:
    """Turns any Alpaca or network error raised inside ``with`` into a BrokerError."""
    try:
        yield
    except APIError as exc:
        status = cast(int | None, exc.status_code)
        kind: ErrorKind = "unavailable"
        if status in (401, 403):
            kind = "authentication"
        elif status == 429:
            kind = "rate_limit"
        elif status is not None and 400 <= status < 500:
            kind = "invalid_request"
        code = None
        try:
            body = json.loads(str(exc))
            if isinstance(body, dict) and body.get("code") is not None:
                code = str(body["code"])
        except (ValueError, TypeError):
            pass
        raise BrokerError(kind, status_code=status, broker_code=code) from exc
    except JSONDecodeError as exc:
        raise BrokerError("invalid_response") from exc
    except RequestException as exc:
        raise BrokerError("unavailable") from exc
    except (ValueError, TypeError, AttributeError, ArithmeticError) as exc:
        raise BrokerError("invalid_response") from exc
