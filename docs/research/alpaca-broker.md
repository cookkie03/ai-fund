# Alpaca for the Broker MVP

Research dated 2026-10-30, official primary sources. Scope: US equities in USD, personal paper account. No SDK installed, no authenticated call and no trading operation performed. The proposals below are neither approved decisions nor implemented behavior. Local context consulted: wiki, operating plan, architecture, decision-log, board and execution.

## Product, environment and credentials

- To manage your own account you use the **Trading API**, with `alpaca.trading.client.TradingClient(api_key, secret_key, paper=True)`. The SDK default is paper, but it is worth making it explicit. `url_override` can change the target: initial proposal, do not expose it in ordinary configuration. [TradingClient](https://alpaca.markets/sdks/python/api_reference/trading/trading-client.html).
- Paper trading: `https://paper-api.alpaca.markets`, live: `https://api.alpaca.markets`; Trading API v2. Paper and live keys are different. Direct authentication via the `APCA-API-KEY-ID` and `APCA-API-SECRET-KEY` headers. Market Data instead uses `https://data.alpaca.markets`, also for the paper account. [Authentication](https://docs.alpaca.markets/us/docs/authentication), [paper](https://docs.alpaca.markets/us/docs/paper-trading).
- **Broker API** is the product for building brokerage services for your own users, with opening/management of their accounts. Our Python `Broker` concept does not imply use of that product. [About Broker API](https://docs.alpaca.markets/us/docs/about-broker-api).
- Market data and the ability to send orders are distinct boundaries. Data feeds, authorizations and rate limits depend on the plan; Basic offers real-time IEX equity coverage, not the whole market. Do not infer SIP availability from the presence of trading credentials. [Market Data API](https://docs.alpaca.markets/us/docs/about-market-data-api).

## Available reads

| Need | SDK method | Content / caution |
|---|---|---|
| Account | `get_account()` | Status, buying power and day trades; do not confuse cash and buying power. [Account](https://alpaca.markets/sdks/python/api_reference/trading/account.html) |
| Positions | `get_all_positions()`, `get_open_position(symbol)` | Open positions; the second call may fail if absent. [Positions](https://alpaca.markets/sdks/python/api_reference/trading/positions.html) |
| Orders | `get_orders(filter)` | Explicit filters to avoid an unintentional partial view. [Orders](https://alpaca.markets/sdks/python/api_reference/trading/orders.html) |
| Instruments | `get_all_assets(filter)`, `get_asset(symbol)` | Presence in the catalog does not imply tradability: check `tradable`. [Assets](https://alpaca.markets/sdks/python/api_reference/trading/assets.html) |
| Market | `get_clock()` | Timestamp, current open, next open/close. [Clock](https://alpaca.markets/sdks/python/api_reference/trading/clock.html) |

The Asset model also exposes `asset_class`, `status`, `marginable`, `shortable`, `easy_to_borrow`, `fractionable`; Position distinguishes `qty` from `qty_available` net of open orders. Quantities/amounts are often strings in responses: proposal, normalize with `Decimal` and keep currency and UTC timestamps. [SDK models](https://alpaca.markets/sdks/python/api_reference/trading/models.html).

## Submission, lookup, cancellation and replacement

The official client implements `submit_order(request)` on POST `/v2/orders`, `get_order_by_id(id)`, `get_order_by_client_id(client_id)` on `/v2/orders:by_client_order_id`, `cancel_order_by_id(id)` and `replace_order_by_id(id, request)`. These methods are broker operations, not strategy validations. [TradingClient source](https://github.com/alpacahq/alpaca-py/blob/master/alpaca/trading/client.py), [SDK orders reference](https://alpaca.markets/sdks/python/api_reference/trading/orders.html).

`client_order_id` identifies the order and is searchable; the current POST reference allows up to 128 characters. It does not amount to a general **exactly once** guarantee. On timeout the order may have already reached the market: Alpaca prescribes not resending it and not considering it cancelled before confirmation; check the dashboard and contact support if it remains ambiguous. [Create Order](https://docs.alpaca.markets/us/reference/postorder), [Timeout FAQ](https://docs.alpaca.markets/us/docs/working-with-orders#faq).

**Recovery proposal:** persist intent and client ID before the POST; on an uncertain response classify `submission_unknown`, look up the order and reconcile account/positions/orders; a single 404 does not prove non-execution. If the ambiguity remains, suspend new actions for that intent and request operational confirmation, without generating a new ID to retry blindly.

A successful PATCH does not guarantee replacement: the original may fill first and the replacement be rejected. Some pending states prevent replace; fractional quantities are not modifiable, notional non-IPO orders are not replaceable. Keep links between the old and new order. [Replace Order](https://docs.alpaca.markets/us/reference/patchorderbyorderid-1).

## Limit with SL/TP: constraints and gaps

For the wiki requirement «limit + SL + TP mandatory», bracket is the candidate: entry with `order_class=bracket`, TP `limit_price`, SL `stop_price` and optional `limit_price` for stop-limit. Exits active only after **full** fill of the entry; one cancels the other, but both may fill in very fast markets. Cancel of one leg cancels the other open ones; partial TP adjusts the SL quantity. TIF `day`/`gtc`, extended hours forbidden; TP above SL for buy, vice versa sell. Stop at least $0.01 away from the applicable base price. Limit/stop prices: at most 2 decimals from $1, 4 below $1. The legs can be retrieved with `nested=true`. [Orders at Alpaca](https://docs.alpaca.markets/us/docs/orders-at-alpaca).

**First order proposal:** positive whole quantity, limit entry, bracket, `extended_hours=False`; choose `day` or `gtc` explicitly according to the required duration (decided on 2026-12-22: `gtc`. **Not verified on a paper account:** that `gtc` also applies to the exits, and that Alpaca cancels old GTC orders by itself, after 90 days as far as we remember; the missing-stop warning covers that case). The policy must address the period with a partially executed entry and exits not yet activated. Do not declare continuous protection just because the bracket POST succeeded. Before submission, a persistent intent, account/asset checks, prices and quantities, leg confirmation and recovery are required.

The official sources on **fractional shares are inconsistent**: the dedicated page describes market/limit/stop/stop-limit DAY, quantity or notional (mutually exclusive), `fractionable` asset, and forbids fractional shorting. [Fractional Trading](https://docs.alpaca.markets/us/docs/fractional-trading). The POST reference and the SDK docstrings still limit fractional quantities to market/DAY and notional to market. [POST](https://docs.alpaca.markets/us/reference/postorder), [SDK Requests](https://alpaca.markets/sdks/python/api_reference/trading/requests.html). None of this evidence is enough to promise fractional brackets: proposal, exclude them from the first order slice and verify them separately on paper if required.

For simple extended hours orders the current reference allows DAY or GTC limit; do not transfer this capability to the bracket. [POST](https://docs.alpaca.markets/us/reference/postorder). Shorts depend on borrow availability and account requirements: check current asset flags, not a static list. The documentation requires at least $2,000 equity for margin/short and distinguishes ETB and locates. Initial proposal: long-only until the short policy is specified. [Margin and Short Selling](https://docs.alpaca.markets/us/docs/margin-and-short-selling), [Asset](https://alpaca.markets/sdks/python/api_reference/trading/models.html#asset).

## Lifecycle, events and errors

`trade_updates` on `wss://paper-api.alpaca.markets/stream` broadcasts `new`, `partial_fill`, `fill`, `canceled`, `expired`, `done_for_day`, `replaced` and further acceptance/rejection/pending events. The message contains the order; the fill `qty` is incremental, distinct from the cumulative `filled_qty`. `done_for_day` does not necessarily equal a definitive terminal state. [Websocket Streaming](https://docs.alpaca.markets/us/docs/websocket-streaming). SDK: `TradingStream(..., paper=True)` and `subscribe_trade_updates(handler)`. [TradingStream](https://alpaca.markets/sdks/python/api_reference/trading/stream.html).

**Reconciliation proposal:** keep the native state beyond the normalized view; distinguish a cancel request from a confirmed cancellation; do not reduce everything to submitted/filled/rejected/cancelled. At startup and after a disconnection, re-read orders, legs and positions from the broker; deduplicate events and update cumulative quantities without summing twice. The consulted sources do not establish durable/exactly-once replay for this stream: the socket is not enough as a register of truth.

Trading/Paper support publishes **200 requests/minute per account** and HTTP 429; the page is dated December 2022, so treat the value as a reference to reconfirm at integration. Do not confuse it with Broker API or Market Data limits. [Trading support](https://alpaca.markets/support/usage-limit-api-calls). POST documents 403 for insufficient buying power/shares and 422 for invalid parameters. [POST](https://docs.alpaca.markets/us/reference/postorder). The SDK REST client handles retries configured per HTTP code; verify the release actually pinned before adding other external retries. [Official REST client](https://github.com/alpacahq/alpaca-py/blob/master/alpaca/common/rest.py).

**Error proposal:** preserve HTTP status/broker code; distinguish authentication, validation, unavailability/rate limit, missing resource and uncertain write outcome. Retry reads with budget/backoff; no generic retry of writes after timeout/transport error. Unknown remote outcome and rejected order are different states.

## What paper proves

Paper simulates fills via real quotes, without sending orders to the exchange. It does not simulate impact, leakage, latency slippage, queue position, price improvement, regulatory fees or dividends. It does not compare the requested quantity with NBBO liquidity: it can fill unrealistic quantities. It produces random partial fills in 10% of eligible cases. The Paper Only account has IEX data, while the simulator uses NBBO: a difference useful to understand apparently discordant prices. [Paper Trading](https://docs.alpaca.markets/us/docs/paper-trading).

A future paper trial can validate connectivity, mapping and observed lifecycle; it does not prove live executability or strategy profitability.

## Proposed small contract and order of steps

1. **Read-only slice**, consistent with the [architectural proposal](../architecture.md): `Broker.get_account()`, `get_positions()`, `get_orders(query)`. Project models for account/position/order, decimal amounts, broker/client ID and preserved native state; explicit filters, sorting and query completeness. An offline fake and a replaceable Alpaca adapter, same observable behavior. Assets/clock remain capabilities to add when the next flow requires them.
2. **Paper order slice**, separate: lookup by client ID, submit limit bracket and cancel; durable intent log in execution, reconciliation and timeout case before operational use. Test examples: accept without fill, partial fill, duplicate event, timeout after acceptance, cancel concurrent with fill, restart with open legs.
3. **Replace and further capabilities** only with a concrete case and tests of the related lifecycle. Do not duplicate the whole SDK in the contract.

The Broker transports and normalizes; execution keeps intents, applies policy and coordinates recovery. The first read slice requires neither a real nor a paper order. Credentials, active account, actually enabled features and SDK release remain to be verified when moving to integration.
