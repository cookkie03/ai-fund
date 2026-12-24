# Architecture

How the code is organized and why. Requirements and decisions live in the wiki (`wiki/system/foundation/codebase-architecture.md`, `decision-log.md`); decisions with lasting effect on the code are ADRs in [`docs/adr/`](adr/). This page is the source of truth for the module map and the dependency rules; the README links here instead of repeating them.

## Process model

One Python process hosts every account ([ADR 0007](adr/0007-zero-config-multi-account.md)). The supervisor (`runtime/supervisor.py`) keeps one `Runtime` per account. Each `Runtime` (`runtime/core.py`) is the only writer of its account's SQLite database, under an exclusive OS lock ([ADR 0003](adr/0003-single-writer-event-driven-runtime.md)), and runs its own event-driven scheduler (`runtime/scheduler.py`). Clients (cockpit, CLI, MCP server, Telegram) only talk HTTP/SSE to `runtime/http.py`. The same process serves the compiled cockpit.

Files: `<data_dir>/control.db` (user, sessions, accounts, encrypted secrets, LLM endpoints) and `<data_dir>/accounts/<id>/office.db` (one per account). `config/paths.py` resolves both.

## Packages and dependency direction

Imports go from top to bottom only; there are no package cycles (checked with an import-graph script during the #61 cleanup).

```text
interface            CLI, MCP server and the HTTP client they share (thin clients of the Runtime)
runtime              process host: Runtime, supervisor, HTTP API, commands and handlers, jobs, read model, Bridge
bootstrap.py         composition root: builds the Office for an account from real or test components
workflows            Office (task delivery and scheduling loop) and CycleRunner (one ticker analysis cycle)
tools                what an agent can read and do, grouped per role
execution            order drafts, Risk Gate, OrderFlow, TradeManager, broker reconciliation
data                 DB-first data cache, OpenBB gateway and providers, symbol resolution
storage              SQLite stores (office DB, control DB, auth, secrets), migrations, retention
config               environment names, built-in defaults, paths, office settings
leaf packages        agents (harness that runs them), analysis (pure calculations), brokers (Alpaca adapter),
                     scheduling (scheduled-task rules), prompts (system prompts and loader)
```

Rules:
- Vendor SDKs stay in their adapter: Alpaca in `brokers/alpaca.py`, `data/providers/alpaca_news.py` and `runtime/broker_stream.py`, OpenBB behind `data/openbb_gateway.py`. Everything else uses project types.
- `storage` persists and never calls a vendor or an LLM. The DB is the single source of truth ([docs/code-standards.md](code-standards.md)).
- No agent tool sends an order to the broker. Orders reach the broker only through `execution/order_flow.py`, after the Risk Gate.
- Environment variables (`AI_FUND_*`, [ADR 0009](adr/0009-ai-fund-names-with-legacy-fallback.md)) are named and read in `config/env.py`; built-in defaults are in `config/defaults.py`. Settings chosen in the cockpit are versioned in the DB ([ADR 0006](adr/0006-versioned-configuration.md)).
- `bootstrap.py` is where implementations are chosen; modules receive their dependencies.

## Main flows

**Analysis cycle.** A scheduled task (`scheduling/tasks.py`) reaches `Office.deliver` (`workflows/office.py`), which opens a cycle and runs `CycleRunner` (`workflows/cycle.py`). Each agent runs on the harness (below) with the tools from `AgentEnvironment.tools_for` (`tools/environment.py`). The Portfolio Manager accepts or defers the order draft (`tools/drafting.py`, `execution/order_draft.py`); an accepted draft goes to the order flow (`workflows/cycle_decisions.py`).

A delivery that raises is retried after 1 minute, 2, 4… up to an hour; the task stays `pending`. After 8 failed deliveries it is `failed`, is not tried again, and the inbox says so.

**Agent harness.** Cycle, Market Analyst and Bridge call `AgentHarness.run` (`agents/harness.py`); `agents/pi_harness.py` implements it with Pi, in one short Node process per agent turn (`agents/pi/`). Pi asks the model; every tool runs in Python. `agent_harness` in `config/office.toml` names the harness and `bootstrap._build_harness` builds it. Every run ends with an `agent.run_finished` event: run ID, agent, cycle, tokens, cost, error. See [ADR 0010](adr/0010-pi-agent-harness.md).

**Orders.** `OrderFlow.process_accepted_order` (`execution/order_submission.py`) runs the Risk Gate (`execution/risk_gate.py`), queues the order for approval or submits it once per `client_order_id`. A Portfolio Manager sell sends no new order (`execution/sell_submission.py`): it moves the take profit of the open bracket, is stored with the id of that take-profit order, updates the target of the trade, and supersedes an earlier sell of the same position. The halt (`execution/order_cancellation.py`) cancels every working order and repeats at each broker sync until the resume; statuses change only when the broker confirms. It undoes a Portfolio Manager sell by putting the original target back, because cancelling a take profit would cancel the stop too. Entry brackets are GTC, so stop and target protect the position until they are cancelled. A buy still unfilled when the scheduled check of its ticker is due is cancelled before the cycle starts, or at the next broker sync. Each sync also compares every open trade with its live stop (`execution/position_stops.py`) and warns once in the Inbox when shares have none; it never places a stop. A trade whose position is gone takes price and time from the sale at the broker, also one made by hand (`execution/closed_positions.py`); while the sales cannot be read it stays open. Broker updates arrive from the stream or the periodic sync and are applied by `execution/broker_sync.py`; fills open and close trades in `TradeManager` (`execution/trade_manager.py`, `execution/trade_exits.py`). The portfolio sync (`runtime/portfolio_handlers.py`, every 15 s while the market is open) passes each held position's broker price to `TradeManager.on_price`, which trails the bracket's stop at the broker first and records it only once the broker holds it; the ATR is the one the order draft was computed with, stored with the order. Trades whose stop or ATR is a placeholder are never trailed.

**Trade reviews.** When a trade closes completely, `TradeManager` queues one task for its ticker agent (`trade_review`). The Office runs it outside any cycle (`workflows/trade_review.py`) as two separate runs: the first judges the decision and sees only what was recorded before the entry order was created; the second sees the result and writes one lesson. Each run has a single tool that only collects the answer. The review goes to `trade_reviews`, whose rows never change; profit, risk multiple and duration are calculated from `trades` (`analysis/trade_results.py`). A failed review is retried (1 minute, 2, 4… up to a day), and at startup the closed trades without a review are queued again, except those closed before migration 018. Each cycle opens with the last 3 lessons on its ticker (`workflows/pm_context.py`); the ticker agent and the Portfolio Manager find the rest with the read-only tool `search_trades`. Luca can add his own review from the cockpit (command `review_trade`): it is a separate row, optional, and it neither changes nor delays the agent's, which never sees it while judging that trade. Agents read his latest version as a signed, dated quote written by one function, `luca_opinion` (`storage/office/reviews.py`).

**Commands.** `POST /v1/commands/{name}` (`runtime/api/commands.py`) validates a typed command (`runtime/commands.py`) and `Runtime.execute` runs its handler from `HANDLER_MAP` (`runtime/command_dispatch.py`) in one transaction with its events. Committed events go to the event log and the SSE stream (`runtime/events.py`, `runtime/api/events.py`).

**Reads.** `GET /v1/read/*` (`runtime/api/reads.py`) is served by `ReadModel` (`runtime/queries.py`) over read-only connections; one mixin per cockpit area lives in `runtime/reads/`.

**Market data.** `DataCache` (`data/cache.py`) answers from the DB while fresh and refetches through OpenBB otherwise; `data/market_data_setup.py` wires the vendor per data kind; `data/contracts.py` says what a vendor adapter must offer. Prices are fetched incrementally (`data/price_window.py`). See [data-acquisition.md](data-acquisition.md) and the generated [data-matrix.md](data-matrix.md).

## Code conventions

- Large aggregates are split into mixins that keep the public class and its API: `OfficeDB` (`storage/office/`), `ReadModel` (`runtime/reads/`), `ControlStore`, `DataCache`, `OrderFlow`, `TradeManager`, `CycleRunner`, `Office`, `OpenBBProvider`, `BridgeRunner`. Each mixin module names its concern.
- HTTP routes are registered per area by `register_<area>_routes` in `runtime/api/`; agent tools by `add_<group>_tools` in `tools/agent_tools/`; Bridge tools in `runtime/bridge_*_tools.py`.
- Modules are named after their domain (snake_case in Python, kebab-case in the frontend). No `utils`, `helpers`, `common` or `misc` modules.
- Every module opens with a one-line docstring stating its purpose.

## Files over 400 lines

Kept on purpose:
- `storage/migrations.py`: append-only list of applied schema migrations; editing or splitting applied entries is forbidden.
- `runtime/core.py`, `storage/retention.py` (417–444 lines): each is dominated by one long method (command execution, the retention job). Splitting those methods changes control flow on decision paths and needs characterization tests first; it is not a pure move.
- `scripts/dev_cockpit_scenario.py` and test modules over 400 lines: scenario data and test cases grouped by the behavior they cover.
- Frontend: `src/lib/runtime/demo-data.ts` (demo fixtures), `src/ds/ui/sidebar.tsx` (vendored shadcn/ui component), and pages/components under redesign (`src/app/settings/accounts.tsx`, `src/app/pages/settings.tsx`, `src/features/chart/chart-view.tsx`), which are not restructured without Luca's approval.

## Frontend

React + TypeScript (Vite). `src/app/` pages and shell, `src/features/<area>/` data access (`api.ts`, `hooks.ts`, types) per cockpit area, `src/ds/` the design system (shadcn/ui on Base UI), `src/lib/` runtime client and shared formatting. See [frontend.md](frontend.md).
