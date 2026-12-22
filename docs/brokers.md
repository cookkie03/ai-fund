# Broker Module

Status: read-only implementation, 2026-10-31. Code in [`brokers/`](../brokers/). The module reads the account; it does not decide investments and does not send orders.

## Contract and files

| File | Responsibility |
|---|---|
| [`interface.py`](../brokers/interface.py) | `Broker`, a `Protocol` with three read operations |
| [`models.py`](../brokers/models.py) | Project immutable models and `BrokerError` |
| [`alpaca.py`](../brokers/alpaca.py) | Alpaca mapping, client construction and error translation |

Callers use the contract and project models; SDK types stay inside the adapter. `Broker` is a structural contract: a future implementation or a fake can satisfy it without inheriting from a base class.

```python
class Broker(Protocol):
    def get_account(self) -> Account: ...
    def get_positions(self) -> tuple[Position, ...]: ...
    def get_orders(self, query: OrderQuery | None = None) -> tuple[Order, ...]: ...
```

No method sends, cancels or replaces orders, on purpose: that is the separate `BracketBroker` contract in `execution/order_types.py`, implemented for Alpaca by `AlpacaBracketAdapter` (`execution/broker_adapters.py`) and used by the order flow after the Risk Gate.

## Connection and usage

In the product the keys come from the encrypted control DB: `storage/account_env.py` puts them in the account environment and `bootstrap.py` (`_connect_broker`) opens the connection. By hand, with the variables set in the shell:

```python
from brokers.alpaca import AlpacaBroker
from brokers.interface import Broker
from brokers.models import OrderQuery

broker: Broker = AlpacaBroker.from_env()
account = broker.get_account()
positions = broker.get_positions()
aapl_orders = broker.get_orders(OrderQuery(status="all", symbols=("AAPL",), limit=50))
```

`from_env()` requires `ALPACA_API_KEY` and `ALPACA_SECRET_KEY`. Missing or empty variables produce `ValueError` before calling the network. It does not load `.env` automatically. `ALPACA_TRADING_URL` is mandatory too: the address and the keys decide which account (paper or live) is used, with no default. `AlpacaBroker.from_credentials(api_key, secret_key, trading_url)` takes the values directly.

`AlpacaBroker(client)` receives an already-built `TradingClient`: it allows replacing transport in tests. Whoever uses the constructor directly is responsible for client configuration; the constructor does not check that it is paper. All exposed methods remain read-only. The supported range is `alpaca-py>=0.44,<0.45`, with 0.44.0 resolved in `uv.lock`.

## Returned data

Models are `dataclass(frozen=True)`; collections and order legs are tuples.

- `Account`: identifier, status, currency, `cash`, `equity`, `buying_power`, `trading_blocked`. Liquidity is distinct from buying power, which may include margin. `trading_blocked=False` alone does not attest authorization or the ability to trade.
- `Position`: instrument, asset class, side, total and available quantity, average entry price, current price, value and unrealized P/L. Amounts may be absent where Alpaca does not provide a value; shorts keep side and quantity returned by the broker.
- `Order`: broker and client identifiers, instrument and asset class when available, side, type, status, quantity or notional, executed quantity, prices, timestamp and nested legs.

Amounts and quantities are `Decimal`; the adapter rejects non-finite numeric values. Order timestamps are normalized to UTC; unavailable information remains `None`. Vendor values for status, side and asset class are stored as strings, avoiding reducing them to an incomplete list of project states.

The strategic scope is US equity/USD, but the adapter does not remove positions or orders of other asset classes present in the account. A complete view of exposures serves monitoring; trading eligibility rules will be applied by execution.

## Order filters

`get_orders()` without parameters is equivalent to `OrderQuery()`:

| Field | Default and constraints |
|---|---|
| `status` | `"open"`; `"closed"` and `"all"` also admitted |
| `symbols` | `()` means no filter; requires a non-empty tuple of symbols without spaces at the margins |
| `limit` | 100; integer from 1 to 500, excluding booleans |
| `after`, `until` | Optional, with timezone; exclusive extremes; if both present, `after` precedes `until` |

Orders are requested from most recent to least recent, with `nested=True` to preserve legs. The response is a limited window: there is no automatic pagination and it does not necessarily represent the complete history. A result of length equal to the limit does not prove that no other orders exist.

## Errors and operational limits

A read error is not transformed into an account or empty list. The adapter returns `BrokerError`, with `kind`, optional HTTP `status_code` and optional `broker_code`:

| `kind` | Meaning |
|---|---|
| `authentication` | HTTP 401/403 |
| `rate_limit` | HTTP 429 |
| `invalid_request` | Other HTTP 4xx errors |
| `unavailable` | Transport errors or HTTP response not classified in the previous categories |
| `invalid_response` | Invalid JSON even with HTTP 200, missing required fields, invalid amounts or timestamps, unmappable response |

`alpaca_client()` builds the SDK client for both reads and orders and mounts an `HTTPAdapter` with connection timeout of 5 seconds and read timeout of 30 seconds per request. The client passed directly to the constructor remains configured by the caller. The SDK may retry some reads according to its own policy: these timeouts are not a total deadline, and the module does not add a second retry policy.

Alpaca SDK 0.44 does not expose a public parameter for this timeout: adapter mounting uses `client._session`, a private detail confined in `alpaca.py`. This small dependency on the SDK implementation requires re-running the timeout regression test at every client upgrade.

The three reads are distinct requests, not an atomic snapshot of the account. This slice does not offer streaming, periodic reconciliation or persistent history.

## Tests and checks

```bash
uv sync --locked
uv run pytest
uv run ruff check .
uv run ruff format --check .
uv run mypy
```

Verification of 2026-10-31: **25 offline tests passed and 1 integration test skipped**. The offline suite traverses the contract with the real SDK and simulated HTTP: checks mapping, amounts, filters, legs and timestamps, paper configuration and errors. Regressions on invalid JSON with HTTP 200 and factory timeouts were verified by first going from the failing test to the working fix (RED → GREEN). It does not require keys. `mypy` verifies the broker package in strict mode.

The test on the paper service is separate and explicit. Copy `.env.example` from the root into `.env` and fill in the two paper keys only on the local computer; do not send them in chat. The `.env` file is excluded from Git. Then run:

```bash
uv run --env-file .env pytest --alpaca-paper tests/integration -q
```

Without `--alpaca-paper` the integration test is skipped. With the flag, missing credentials cause an error. The test reads only and does not place orders. No test on an Alpaca account was performed in this session: credentials were not available. Connection examples are therefore not verified against the service.

For simulation limits, API and constraints of future orders see the [official Alpaca research](research/alpaca-broker.md). The implemented behavior is distinct from the broader plan of the [wiki execution](../wiki/system/execution/execution.md).
