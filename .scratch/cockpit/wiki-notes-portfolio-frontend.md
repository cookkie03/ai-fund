# Portfolio frontend: wiki notes

Branch `claude/portafoglio-frontend-06bcf6`. Contract: `.scratch/cockpit/handoff-backend-portfolio.md`; direction: `.scratch/cockpit/surface-brief-portfolio.md`; review: `.scratch/cockpit/review-portfolio.md`.

## What exists

- `/portafoglio` page (`frontend/src/pages/portafoglio/`): header with account and freshness, summary band, equity curve (lightweight-charts, periods 1D–All, SPY indexed to 0%, drawdown in its own panel), bar allocation with threshold tick, then Positions, Operations, Performance (metrics + attribution by position, sector, agent), Risk and constraints (current usage, modification with reason and review, history). Mobile 390: compact summary, 220 px curve, positions list with bottom sheet, allocation inside Risk tab.
- Data in `frontend/src/features/portfolio/` (`types.ts` with exact contract names, `api.ts` adapter, `hooks.ts` TanStack Query with keys `["pf", …]`). SSE events in `lib/runtime/provider.tsx`: `portfolio.updated`, `position.changed`, `risk_limits.updated` invalidate `pf` keys.

## Adapter: backend endpoint and fallback

Each adapter tries the endpoint; if the Runtime responds 404 "not found" it falls back and says so in the source note.
| Read/command | Without endpoint |
|---|---|
| `portfolio_summary` | Reconstructed from `portfolio`, `equity_history`, `trades` (NY trading day). |
| `positions` | From `portfolio` + `orders`; sector and agent n/a. |
| `allocation` | Per position with default limits; per sector unavailable. |
| `performance` | Return and drawdown from curve, trade statistics from trades; vol/Sharpe/Sortino n/a. |
| `attribution` | Per position only. |
| `risk_limits` | Default limits + derived usage; modification disabled. |
| `risk_limits_history` | Unavailable, with endpoint name. |
| `close_position`, `modify_exit`, `update_risk_limits` | Banner "command not yet exposed"; primary disabled. |

Verified end-to-end on branch `claude/portafoglio-backend-e1577c` (dev server on 8772): all reads and the three commands respond 200 and the page uses no fallback.

## To remember

- **Dry-run previews**: names are the backend's (`reference_price`, `estimated_value`, `estimated_realized_pnl`, `qty_remaining_after`, `previous_stop_price`, `previous_target_price`, `risk_gate: {allowed, reasons}`); the frontend normalizes them into its internal types.
- The frontend sends `confirm: true` even with `dry_run: true`: the backend accepts it (requires confirm only without dry_run).
- `portfolio_summary` with `ts: null` = account never synced: the page shows "No snapshot", not $0.
- Dev fixture: `COCKPIT_PORTFOLIO_FIXTURES=1` (only `vite serve`) answers to reads and commands with mutable state and puts the **Example data** tag in the header. It doesn't exist in build.
- `components/panel-tabs.tsx`: the click focuses the trigger, so tabs respond also to a click without mousedown (assistive technologies). Applies to all cockpit tabs.

## Open

- In Halt even tightening the stop is blocked in the UI; the backend allows it (reduces risk). Unblock only for tighter stop.
- `AlpacaBracketAdapter.close_position` tested only with fake broker (backend note).

## Startup
```bash
# fixture (no Portfolio backend needed)
COCKPIT_RUNTIME_URL=http://127.0.0.1:8769 COCKPIT_PORT=5178 COCKPIT_PORTFOLIO_FIXTURES=1 npx vite
# without fixture, against a Runtime with Portfolio backend
COCKPIT_RUNTIME_URL=http://127.0.0.1:8766 COCKPIT_PORT=5178 npx vite
```
