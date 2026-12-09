# Portfolio: finish review, critique, audit

> ⚠️ DEGRADED: single-context (subagent models unavailable). Sonnet and Haiku answered `model_not_found` (404); Opus/Fable are excluded by rule. Review, critique and audit were done in the same context as the build, on Playwright captures 1440×900 and 390×844: dev fixture (Vite 5178, synthetic Runtime 8769) and real Runtime from backend branch (`scripts/dev_cockpit_server.py` on 8772, Vite 5179 without fixture).

## Verifications performed
- `impeccable first-viewport` desktop and 390: thesis (`[data-region="summary"]`) 100% in first viewport, tabs at the fold and clickable, no gap beyond 45 px. Numbers passed with `--figures-supplied`: they come from the Runtime; in fixture mode the header carries the **Example data** tag.
- `impeccable detect` on `frontend/src/pages/portafoglio` and `index.css`: 0 findings.
- Playwright, both on fixture and real backend: SPY toggle (`aria-pressed`), period, 50% partial close with dry-run preview and send (JPM 35 → 17 on backend), stop modification with preview, three tabs with real click, constraint modification (value, reason, Review, Confirm: new version in history), bottom sheet mobile, Risk and Performance tabs at 390. Zero console errors, 0 px horizontal overflow at 390.

## Finish review
Layout: **ship after 5 material fixes (applied)**.
- Persistence: Legend world intact. Borderless desk tiles, radii at 4 tokens, up/down only for P&L, warn = close, down = exceeded, azure only for the capital-committing action (Sell N shares, Apply, Confirm and apply).
- Contract fidelity: overview (equity, today, P&L, invested/cash, curve with periods and SPY indexed, drawdown in its own panel, bar allocation with threshold), four tabs, actions with dry-run and confirmation, constraints with reason and history, 390 px. All present.
- Ceiling: the proper mark is the **threshold tick**: every exposure is drawn against its limit, and in constraint review the tick shifts above current usage showing the state change before confirming.
- Material fixes: (1) dry-run preview field names didn't match backend (`reference_price`, `estimated_value`, `estimated_realized_pnl`, `qty_remaining_after`, `previous_stop_price`, `risk_gate.allowed`) → normalizers and fixtures aligned, verified on real backend; (2) top bar and page showed different equity in fixture mode → fixture also answers to `portfolio`; (3) today's change calculated on UTC day → New York trading day like the top bar; (4) overlapping labels of the two chart panels → margins and drawdown panel stretch; (5) Radix tabs didn't respond to `click()` without mousedown (assistive technologies) → click focuses trigger and automatic activation selects (`components/panel-tabs.tsx`, applies to entire cockpit).

## Critique (Nielsen, 0–4)
| Heuristic | Score | Note |
|---|---|---|
| Visibility of system status | 4 | Snapshot freshness with age in warn, broker stream, Halt in banner, "ago" in history. |
| Match between system and real world | 4 | Account statement vocabulary (Invested, Cash, Open risk), natural English, NY trading day. |
| User control and freedom | 3 | Every capital action has preview, Cancel and Back; no undo after send (broker doesn't provide it). |
| Consistency and standards | 4 | Same tiles, marks, Approve/Reject dialogs reused from Terminal. |
| Error prevention | 4 | Dry-run before primary, limits with bound, mandatory reason, Review with before → after. |
| Recognition rather than recall | 4 | Every figure carries its comparison term (threshold, reserve, max positions). |
| Flexibility and efficiency of use | 3 | Quick pick 25/50/75%, sortable table, tab remembered. Missing keyboard shortcut for tabs. |
| Aesthetic and minimalist design | 4 | One large figure only, no pie chart, color only where there is a state. |
| Help users recognize, diagnose, and recover from errors | 4 | Risk Gate reasons verbatim in dialog, missing endpoint named in unavailable states. |
| Help and documentation | 3 | Hint on every metric and constraint; insufficient metrics say how many observations are needed. |

Top residual design issues (non-blocking):
1. With SPY the portfolio line stays red if the period is negative even when it beats SPY: that's the rule (color = direction), comparison is in legend "(+1.12% vs SPY)".
2. Allocation tile at 1440 has air at the bottom when there are few sectors.
3. Account name truncated in top bar at 390 is from the shell, not this page.

## Audit
| P | Where | Problem | Status |
|---|---|---|---|
| P1 | `features/portfolio/api.ts` normalizers | Preview names different from backend: preview would be empty and gate always "ok". | Fixed |
| P1 | `components/panel-tabs.tsx` | Tabs not activatable with a click without mousedown. | Fixed |
| P2 | `pages/portafoglio/equity-chart.tsx` | Canvas had no text alternative. | `role="img"` with summary (value, return, SPY, max drawdown) |
| P2 | `equity-chart.tsx` | Every live refetch (`portfolio.updated`) destroyed and recreated the chart, losing crosshair. | Creation separate from `setData` |
| P2 | `features/portfolio/api.ts` `fetchSummary` | Portfolio never synced (`ts: null`) shown as $0. | Now "No snapshot" |
| P3 | `position-actions.tsx` | Initial stop/target/limit values with decimal point, rest of UI with comma. | Fixed |
| P3 | `position-actions.tsx` | In Halt even tightening the stop is blocked; backend allows it. | Open (follow-up) |

Contrast: secondary text in `fg-subtle` on grounds as in the rest of the cockpit; no text in `fg-faint`. Signals never color only: state with icon and word, P&L with sign.
