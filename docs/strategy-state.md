# Strategy state

Superseded ([ADR 0012](adr/0012-one-language-typescript.md)): the TypeScript program has no `StrategyState` contract. Kept because the research notes link to it.

Status: **initial contract implemented and verified** as of 2026-11-01. Not yet the final LangGraph schema.

## Scope

`StrategyState` represents a deterministic evaluation of a symbol for a specific strategy and run. The common structure stays stable while each strategy brings its own parameters in `StrategyDefinition.parameters` and its own features in `MarketContext.features`.

This avoids encoding fields like `sma_20` in the contract, which belong to the strategy definition/version and signal provenance, not to state identity.

## Current contract

- `StrategyDefinition`: identity, family, timeframe, directional mode and versioned parameters.
- `MarketContext`: reference price, source watermark and numeric features.
- `Signal`: direction (`long`, `short`, `flat`), normalized score between -1 and 1 and motivation.
- `RiskPlan`: stop loss and quantity for non-flat signals.
- `StrategyState`: `run_id`, symbol, evaluation date, definition, context, signal and risk plan.

`is_ready_for_trade()` considers a `flat` state without a risk plan ready; an operational signal requires a `RiskPlan`. Strategy-specific rules reject incompatible directions, e.g. `short` for `long_only`.

## MVP example

```python
StrategyDefinition(
    key="trend-following-hourly",
    version="0.1",
    family="trend_following",
    timeframe="1h",
    direction_mode="long_only",
    parameters={"fast_window": 20, "slow_window": 50},
)
```

Windows, indicators and operational rules belong to the versioned strategy definition; they will be closed in the backtest protocol. The contract is deliberately more general to support, later, mean reversion, pairs trading or multi-feature strategies without changing the base form.

## Known limits

- Does not yet serialize state for LangGraph or SQLite.
- Does not yet contain per-feature provenance, costs, portfolio context or audit trail.
- Does not authorize orders: the risk gate and execution are later modules.
- `parameters` and `features` are flexible but must receive specific validation when a concrete strategy is implemented.

Related pages: `wiki/system/investment/state-schemas.md`, `wiki/strategy/index.md`, `wiki/system/quant/quant-backtesting.md`.
