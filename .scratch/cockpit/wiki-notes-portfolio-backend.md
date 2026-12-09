# Portfolio backend: wiki notes

Branch `claude/portafoglio-backend-e1577c`. Contract: `.scratch/cockpit/handoff-backend-portfolio.md`; API reference updated in `docs/dashboard.md` §2.5.

## What it does
- **Read model**: `portfolio_summary`, `positions`, `allocation`, `performance`, `attribution`, `risk_limits`, `risk_limits_history`; `trades` extended (`pnl`, `r_multiple`, `duration_s`, `proposed_by`, `stop_price`, `target_price`, `qty_remaining`); `equity_history` with `drawdown_fraction`. Queries in `runtime/portfolio.py` (read-only connection), pure metrics in `analysis/portfolio_metrics.py`.
- **Versioned Risk Gate limits** (`execution/risk_limits.py`, `risk_limits_versions` table, migration 7): `office.toml` remains virtual version 0; every cockpit change is a new version with actor, reason, before/after, Inbox entry and `risk_limits.updated` event. `Office.build_risk_gate_context` and the cycle read the active version at every evaluation (no restart). Risk Gate reasons cite the actual threshold.
- **Commands**: `update_risk_limits`, `close_position`, `modify_exit` (+ `dry_run`). `execution/position_exits.py` (`PositionExits`) handles preview, Halt, Risk Gate and broker; `ClosePosition`/`ModifyExit` are "network" commands (handler outside transaction, like `ApproveOrder`); `dry_run` writes nothing and emits no command events.
- **Trade**: new columns `stop_price`, `target_price`, `initial_stop`, `proposed_by`, `closed_qty`, `realized_pnl` (partial closures: residual quantity = `qty - closed_qty`). `proposed_by` fixed at entry from ticker state (suggestion `buy` with max conviction, otherwise PM decision).
- **Events** (published only at commit): `portfolio.updated`, `position.changed` (`opened|reduced|closed|exit_levels|trailing_stop`), `risk_limits.updated`, new `trade.reduced`; `reconcile_broker` also emits `portfolio.updated`.

## Things to remember
- Bounds: risk per trade 0.1–5%, position 1–25%, sector 5–60%, open positions 1–100, cash reserve 0–50%, min R:R 1–10, earnings embargo 0–10 days. Out of range = `ok:false` with a reason per violation.
- Manual exit = `exit_reason: pm_sell`. A manual sale fill already known at close (fake broker) is not re-applied by stream (`exit_recorded` on order); with real broker the fill arrives from stream and local sales are `pm_sell` (quantity < residual = partial close).
- `modify_exit`: tightening stop is always ok (even in Halt); widening passes only the Risk Gate per-trade check. Protective order modified with broker `modify_stop`/`modify_take_profit`.
- Empty portfolio: `portfolio_summary` at zero with `ts` null. Metrics with little data: `null` + `insufficient`.
- `usage` of limits doesn't include earnings embargo.
- **Not verified on real broker**: `AlpacaBracketAdapter.close_position` (cancels legs, market/limit sale, OCO on residual) is proven only with a fake client; needs a paper account test.
- Dev scenario (`scripts/dev_cockpit_scenario.py`): 6 positions on 4 sectors (Technology ~27% on 32% limit), ~26 closed trades, equity over one year correlated to SPY, one limit change, fake broker executing `close_position`/`modify_exit`. Real HTTP/SSE smoke on port 8770.
