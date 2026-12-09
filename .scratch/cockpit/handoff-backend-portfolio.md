# Handoff: Runtime backend for the Portfolio cockpit page

Repo `/home/luca/trading-agent`, starting branch `feat/cockpit-frontend`. Reply in English, concise, action before explanation. At the end of the work: green tests, clean ruff, `graphify update .`, commit and push on your branch (not on `feat/cockpit-frontend`: the merge is decided by Luca).

## Why

Next page: the Portfolio (`.scratch/cockpit/brief-portfolio.md`, confirmed by Luca). Needs a professional portfolio read model, metrics and attribution, risk constraints **modifiable immediately**, and three new capital actions. Current API: `docs/dashboard.md`. Single-writer architecture: `docs/adr/0003-single-writer-event-driven-runtime.md`. Already exist `/v1/read/portfolio`, `orders`, `trades`, `equity_history`, `bars`, the `approve_order`/`reject_order` commands, the Risk Gate (`execution/risk_gate.py`, limits from `[limits]` of `config/office.toml` via `config/office_settings.py`), the order flow (`execution/order_flow.py`, `execution/trade_manager.py`, `brokers/alpaca_orders.py`).

## Contract (binding: the frontend uses exactly these names)

In the Office, frontend and backend had different field names: here the contract is fixed. If you change it, update this file and `docs/dashboard.md` in the same commit. Account amounts as numbers, percentages as fractions (`0.12` = 12%), timestamps ISO UTC.

1. `GET /v1/read/portfolio_summary` →
   `{ts, equity, cash, invested, cash_reserve_fraction, day_change, day_change_fraction, unrealized_pnl, realized_pnl_today, positions_count, snapshot_age_s, halted}`
2. `GET /v1/read/positions` → list of
   `{ticker, side, qty, avg_entry_price, current_price, market_value, weight, unrealized_pnl, unrealized_pnl_fraction, stop_price, target_price, open_risk, open_risk_fraction, sector, opened_ts, days_held, trade_id, proposed_by}`
   `open_risk` = loss up to stop; `proposed_by` = agent that proposed the trade (from cycle or order draft), `null` if unknown.
3. `GET /v1/read/allocation` → `{by_sector: [{sector, value, weight, limit}], by_position: [{ticker, value, weight, limit}], cash: {value, weight, min_reserve}}`
4. `GET /v1/read/performance?period=1D|1W|1M|3M|YTD|1Y|ALL&benchmark=SPY` →
   `{period, from, to, observations, return_fraction, realized_pnl, unrealized_pnl, max_drawdown_fraction, current_drawdown_fraction, volatility_annualized, sharpe, sortino, win_rate, profit_factor, expectancy, expectancy_r, trades_closed, benchmark: {ticker, return_fraction, beta, correlation} | null, insufficient: [{metric, reason, min_observations}]}`
   A metric without enough data is `null` and appears in `insufficient` with the reason: never a number calculated on 3 points. Benchmark from daily bars already available in the Runtime; if missing, `benchmark: null`. Risk-free at 0 unless explicit configuration; document formulas in `docs/dashboard.md`.
5. `GET /v1/read/attribution?period=` → `{by_position: [{ticker, pnl, contribution_fraction}], by_sector: [{sector, pnl, contribution_fraction}], by_agent: [{agent, pnl, contribution_fraction, trades}]}`
6. `GET /v1/read/trades` existing: add if missing `r_multiple`, `duration_s`, `pnl`, `proposed_by`, `exit_reason` (do not break current fields).
7. `GET /v1/read/risk_limits` →
   `{version, updated_ts, updated_by, limits: {max_risk_per_trade_fraction, max_position_fraction, max_sector_fraction, max_open_positions, min_cash_reserve_fraction, min_risk_reward_ratio, earnings_embargo_days}, bounds: {<name>: {min, max}}, usage: [{limit, current, threshold, status: "ok"|"near"|"breach", detail}]}`
   `usage` shows current usage of each limit (e.g. most exposed sector 0.22 on 0.30); `near` above 80% of threshold.
8. `GET /v1/read/risk_limits_history?limit=` → `[{version, ts, actor, reason, before, after}]`
9. `equity_history` existing: verify it suffices for curve and drawdown over all periods; add `drawdown_fraction` per point if missing.

## Commands (with `Idempotency-Key`, `X-Actor`, `confirm:true`, response `{ok, data, reasons}`)

- `update_risk_limits {limits: {...partial}, reason}`: DB persistence (versioned table with actor, reason, before and after), `config/office.toml` remains initial default. Each value must be within `bounds` (define them prudently: e.g. risk per trade up to 5%, cash reserve at least 0%, R:R at least 1.0); out of range → `ok:false` with reason. **The Risk Gate reads the active version at every evaluation**, not a copy taken at startup. Existing positions are not touched: overshoot appears in `usage`. Inbox entry for every change.
- `close_position {ticker, qty | null, order_type: "market"|"limit", limit_price | null}`: total closure (`qty:null`) or partial. Passes through existing order flow (like `pm_sell`), idempotent, blocked in Halt; updates trade and residual stop on remaining quantity. `data` includes the created order.
- `modify_exit {ticker, stop_price | null, target_price | null}`: moves stop and/or target. Tightening the stop is always allowed; widening recalculates open risk and passes the Risk Gate per-trade check (`reasons` with violated rules). Uses `trade_manager` protective order replacement path.
- No-effect preview: a `dry_run:true` parameter on `close_position` and `modify_exit` returns quantity, estimated value, realized PnL or new risk, and Risk Gate outcome, without writing anything.

## SSE events (in the `events` table, from the real write point, no polling)

`portfolio.updated` (new snapshot), `position.changed` (opening, closing, reduction, new stop/target), `risk_limits.updated`. Verify that existing `order.*` and `trade.*` cover the rest.

## Development scenario

Extend `scripts/dev_cockpit_scenario.py` / `dev_cockpit_server.py`: at least 6–10 positions on 3–4 sectors (one near sector limit), stops and targets, a history of closed trades long enough for all metrics (wins, losses, different exit reasons, different proposing agents), equity history of at least one year, daily SPY bars, orders pending approval, one constraint change in history. The fake broker must execute `close_position` and `modify_exit` so the frontend can test them. Never used in production.

## Verification

Test-first (skill `tdd`): metric formulas on known series, `insufficient` cases, bounds and limit versioning, Risk Gate reading new limits, `modify_exit` tightening (ok) and widening beyond risk (rejected), `close_position` partial and in Halt, events published only at commit. Then real HTTP/SSE smoke test on development server on port **8770** (`--db data/dev-cockpit-portafoglio-be.db`). Update `docs/dashboard.md`.

## Out of scope

`frontend/`, Bridge, full Evaluation, tax reports, multi-currency, CORS.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources. Serena for code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not commit `data/*.db*`, `nohup.out`, `.serena/`, `graphify-out/` (except graph if already tracked), `frontend/tsconfig.tsbuildinfo`.
- Another session builds the page in `frontend/` in parallel: don't touch it. Annotate in `.scratch/cockpit/wiki-notes-portfolio-backend.md` what to register in the wiki (the wiki is written by the main session).
