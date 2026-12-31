# Broker

The only broker is Alpaca: `server/src/brokers/alpaca.ts` (REST) and `alpaca-stream.ts` (order updates). Everything else uses the contract of `brokers/types.ts`.

## The contract

`Broker` reads the account (`getAccount`, `getPositions`, `getOrders`, `getOpenOrders`, `getOrder`, `findByClientId`, `liveExits`, `finishedSells`, `liveStopQuantity`, `isMarketOpen`) and changes orders (`submitBracket`, `closePosition`, `moveStop`, `moveTakeProfit`, `cancel`).

- Every method throws `BrokerError` when the broker cannot be read. An empty answer always means "there is nothing".
- `getOrder` and `findByClientId` return `null` only when the broker answers "not found".
- `BrokerRejected`: the broker said no, nothing changed. `BrokerUnavailable`: timeout, network, rate limit or unreadable answer, so the outcome is unknown.
- Money and quantities of orders are `Decimal`.
- `getOrders` is a limited window (100 by default, at most 500), not the whole history.

## Who may change orders

Only the order flow (`execution/order-flow.ts`), after the Risk Gate. No agent tool reaches the broker. The read-only token cannot send commands.

## Connection

The address and keys of each account are entered in Settings → Accounts and stored encrypted; they decide whether it is a paper or a live account. There is no default address. **Test broker** reads the account and places no order.

## Tests

`server/test/brokers/` runs the adapter against a fake Alpaca; `fake-broker.ts` is what the other tests use. Nothing is verified against the real service: check on a paper account before using real money. Research: [alpaca-broker.md](research/alpaca-broker.md).
