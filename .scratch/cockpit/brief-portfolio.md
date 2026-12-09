# Brief: Portfolio cockpit page

Confirmed by Luca on 2026-11-22. Third page after Terminal and Office, in the existing Legend system (`DESIGN.md`).

## Who and why

Luca manages the portfolio like a desktop banking app, **first professional in information, then pleasant**: the modern feel of Revolut and Trade Republic, but with the information density of a manager (IBKR Portfolio Analyst, Bloomberg PORT as content bar, not look). Works on the same data and same rules as agents; Risk Gate remains sovereign.

## Structure (choice: overview + sections)

**Overview at top, always visible:**
- Equity, today's change (absolute and %), unrealized PnL, realized PnL in the period, invested, cash and cash reserve, number of positions.
- Equity curve with periods (1D, 1W, 1M, 3M, YTD, 1Y, All) and overlayable SPY benchmark; drawdown as area below.
- Allocation by sector and by position, with risk threshold visible (e.g. 30% per sector).

**Tab sections below the overview:**
1. **Positions**: ticker, quantity, average price, current price, value, weight %, unrealized PnL (absolute and %), active stop and target, open risk up to stop (in $ and % of equity), sector, days in position, agent that proposed the trade. Row actions: close or reduce, modify stop and target, ask an agent.
2. **Operations**: orders (pending approval at top, with Approve/Reject as in Terminal) and closed trade history (entry, exit, exit reason, PnL, R multiple, duration, proposing agent).
3. **Performance**: period return, realized and unrealized PnL, max drawdown and current drawdown, annualized volatility, Sharpe, Sortino, win rate, profit factor, expectancy (in $ and in R), SPY comparison (return, beta, correlation). **Attribution**: contribution to return by position, by sector and by proposing agent.
4. **Risk and constraints**: each Risk Gate limit with its current usage (risk per trade, max position weight, sector exposure, number of positions, cash reserve, min R:R, earnings embargo) and state (within, close, exceeded). **Modifiable immediately** with explicit confirmation; every change records who, when, before/after values, reason; modification history visible.

## Actions (all go through Runtime and Risk Gate)

- **Approve/reject orders** pending (existing commands `approve_order`, `reject_order` with `confirm:true`).
- **Close or reduce a position**: total or partial, market or limit, with preview (quantity, estimated value, realized PnL) and confirmation.
- **Modify stop and target** of an open position, with new risk preview; widening stop increases risk and is checked by Risk Gate, tightening is always allowed.
- **Ask an agent**: from a position opens PM or Risk Analyst chat on ticker topic in Office (reuse, no new backend).
- **Modify risk constraints**, with confirmation and reason.

## States

Loading; empty portfolio (no positions, only cash); history too short for metrics (say how many days needed, don't show Sharpe on 3 points); benchmark unavailable; broker disconnected or stale snapshot (with age); Halt active (capital actions disabled with reason); command rejected by Risk Gate (show violated rules); limit above threshold after constraint change (existing positions are not closed: overshoot is reported).

## Phone (390 px)

Compact overview (equity, today, curve), tabs as selector, positions as list with detail sheet; capital actions available with same confirmation.

## Out of scope

Full agent Evaluation (beyond attribution), tax reports, export, multi-currency, options and derivatives, order book.
