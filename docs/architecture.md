# Project structure — approved layout

Status: layout approved by Luca on 2026-10-30; package skeletons created. First read-only Broker contract and Alpaca paper adapter implemented on 2026-10-31; execution and agents still to be developed.

## Single Runtime (implemented and verified 2026-11-20, ADR 0003)

The system adopts a **single-writer single Runtime** architecture:
- **Runtime process**: a single always-on Python process (`runtime/core.py`), sole writer of the SQLite database under exclusive OS lock (`<db>.lock` with `fcntl.flock`).
- **Event Bus & Event Log** (`runtime/events.py`): append-only `events` table in SQLite with transactional `on_commit` hook in `OfficeDB.transaction()`. Rollback discards uncommitted events.
- **Zero-polling event-driven scheduler** (`runtime/scheduler.py`, `runtime/jobs.py`): computes `min(next_due_ts(), min(job.next_run()))` and sleeps until timeout or a domain event (`task.enqueued`, `halt.changed`, `stop`). No busy-loop polling.
- **Broker Stream & Fills** (`execution/alpaca_stream.py`, `execution/order_flow.py`): Alpaca websocket `trade_updates` stream in its own thread; `apply_broker_update` handles entry fills (`trade.opened`) and exit TP/SL fills (`trade.closed`) connected to the `TradeManager`. Automatic reconciliation at startup and on every reconnection.
- **HTTP & SSE Transport** (`runtime/http.py`): FastAPI serves on `127.0.0.1:8765` command endpoints (`/v1/commands/{name}` with idempotency), serializable reads (`/v1/read/{name}`) and SSE events (`/v1/events` with historical replay and live streaming). Bearer authentication mandatory on non-loopback bind.
- **Thin clients** (`interface/client.py`, `interface/cli.py`): CLI, cockpit frontend and Telegram communicate exclusively via HTTP/SSE with the Runtime. With the Runtime stopped, the CLI exits cleanly with code 2. Decision: [ADR 0003](adr/0003-single-writer-event-driven-runtime.md); spec: `.scratch/core-runtime/spec.md`.

## Single container and access — 2026-12-06 (ADR 0007, slice 1)

The engine serves the compiled cockpit (`frontend/dist`, copied into the image from a multi-stage Dockerfile) on `/`, with fallback to `index.html` for client routes; `/v1/*` and `/healthz` are never covered. No more nginx nor `TRADING_AGENT_API_TOKEN`. `storage/auth.py` manages `control.db` in the data folder (`/data` in the image, `./data` in development): a user with scrypt password hash, sessions saved per hash, limit of 5 login attempts per minute, `reset-password` file read at startup, internal 0600 token for the CLI. Every `/v1/*` route except `/v1/auth/*` requires the session or the internal token.

## Multi-account and supervisor — 2026-12-06 (ADR 0007, slices 2-3, point 10 amended)

A single process hosts multiple accounts, each with its own database, broker, LLM endpoint and vendor credentials:
- **Control DB** (`<data_dir>/control.db`, same file as `storage/auth.py`): accounts, per-account encrypted secrets, LLM endpoints. Broker, LLM and vendor keys are encrypted at rest with Fernet using a master key generated on first use in `<data_dir>/master.key` (0600); responses expose only the last 4 digits (`*_last4` / `*_set`), never the values.
- **One DB per account** (`<data_dir>/accounts/<id>/office.db`) with the same schema; each account has its own exclusive OS lock (`fcntl.flock`) and its own scheduler thread.
- **Supervisor** (`runtime/supervisor.py`): keeps a `Runtime` per account, starts configured accounts (`start_all`), handles `restart(account_id)` (stops the old one cleanly: `scheduler.stop`, `runtime.stop`, join, then rebuilds), exposes `get(account_id)` and `first_running()` (for legacy `/v1/…` routes). Accounts with incomplete configuration remain in `needs_setup` with an indication of what is missing (`missing`); a startup exception puts the account in `error` with a secret-free `status_detail`.
- **HTTP routing** (`runtime/http.py`): existing runtime routes are built from a shared router and mounted both under `/v1` (first running account, CLI compatibility) and under `/acct/{id}/v1` (per-account). A request to a non-running account returns 503.
- **Account → env mapping** (`storage.control.account_env_mapping`): starts from `os.environ` minus all account-scoped keys (`ALPACA_*`, `LLM_*`, `TRADING_AGENT_DB`, `TRADING_AGENT_ACCOUNT_LABEL`, `OPENBB_*`) so a residual `.env` does not leak into accounts, then overlays account credentials. Readers of `os.environ` (`load_office_settings`, `handle_test_connection`, `_apply_openbb_credentials`, `openbb_credential_configured`, `account_label`) receive the account mapping.
- **OpenBB per account** (`data.openbb_gateway.OpenBBGateway`): applies its account's credentials immediately before each call, under a module lock, and executes the call within the same lock, so two accounts in the same process never see each other's keys.
- **First-boot migration (point 10 ADR 0007, amended 2026-12-06)**: if no accounts exist and `<data_dir>/trading-agent.db` exists, the "Main" account is created adopting that DB file and broker and LLM are imported ONCE from the environment/old secret store (`storage.secrets.runtime_env()`), with the LLM endpoint called by host name. After that the environment is no longer read for those values; accounts are configured from the browser (Settings → Accounts).

## Agent graph prototype — 2026-11-05

`agents/graph.py` contains a prototype separate from the existing runtime: it receives five analyst callables and a PM, plus injected risk gate and completeness check. It validates role, content and timestamp of analyses; routing is provisional and does not execute trades. It integrates no provider or broker. Separately, `agents/desks.py` offers four limited deterministic desks; `agents/portfolio_manager.py` a Portfolio Manager with injected backend and abstention; `agents/risk_adapter.py` applies `execution.risk` to long proposals. `agents/desk_adapters.py` connects the four desks to the graph requiring evidence and timestamp with timezone, using the oldest of the sources; the gate checks symbol identity and long direction. `agents/portfolio_manager_adapter.py` exposes `pm_decision` and always returns `pending` to the graph. The clock is injectable: without clock it uses the caller's `now`, useful for replay but unable to detect time elapsed during the PM. No real backend, full agentic reasoning or definitive routing. Verified `uv run pytest -q` (200 passed, 1 skipped, 2 warnings) and `uv run ruff check agents/graph.py agents/desks.py agents/desk_adapters.py agents/portfolio_manager.py agents/portfolio_manager_adapter.py agents/risk_adapter.py tests/agents` (passed). The definition of Risk and boundaries remains open in the [wiki](../wiki/system/foundation/codebase-architecture.md#decisione-e-confini--2026-11-05).

Subsequent historical sections, including attribution of agent topology to `workflows`, do not prevail over the current decision: the agent graph is under `agents`.

## Agent Office engine (MVP)

The engine replaces the experimental PM review via a generic LLM provider (removed, ADR 0002). Spec: `.scratch/agent-mvp/spec.md`; operating guide: `docs/office-engine.md`.

- `workflows/office.py` (Office: scheduler, `deliver`, `run`) and `workflows/cycle.py` (CycleRunner: one Analysis cycle).
- `workflows/scheduling.py`: Scheduled task, merging, date limits, translators (pure functions).
- `agents/backend.py`: replaceable `AgentBackend` interface; `agents/fake_backend.py` for tests; `prompts/` with system prompts (drafts to review).
- `tools/environment.py`: agent tools per role; no tool sends orders to the broker.
- `execution/order_draft.py`, `risk_gate.py`, `trailing.py`: Order draft, Risk Gate (blocks only), deterministic trailing stop. `execution/order_flow.py` and `trade_manager.py`: approval queue, serial idempotent sending, Trade.
- `storage/office_db.py` (SQLite WAL, migrations), `storage/registry.py` (async registry), `storage/retention.py` (downsampling); `data/cache.py` and `data/refresh.py` (DB-first data).
- `interface/cli.py` (`trading-agent`) and `bootstrap.py` (wiring); `config/office.toml` and `config/office_settings.py`.

The old agent graph prototype (`agents/desks`, `graph`, `portfolio_manager*`, `research`, `risk*`, `workflows/langgraph_workflow`, `paper_runtime`, `trade_cycle`, `triggers`, `analysis/strategy_state`) was removed on 2026-11-18 with its tests. On 2026-11-18 `execution/paper.py` and `execution/risk.py` were also removed (replaced by `order_flow`, `order_draft` and `risk_gate`). The legacy prototype (`storage/sqlite.py`, `portfolio.py`, `data/ingestion.py`, `analysis/indicator_worker.py`, `interface/dashboard.py`, `interface/server.py`, the `scripts/` directory, `compose.yaml` and `Dockerfile`) was also removed.

## Objective

Code readable by Luca as it grows, with broker, data sources, analysis and agents replaceable. The adjacent wiki keeps requirements and decisions; this document presents a possible code organization. The order currently requested by Luca is structure → Alpaca paper broker → further modules.

## Alternatives considered

| Structure | Advantage | Cost |
|---|---|---|
| Responsibility modular monolith (proposal) | Contracts and implementations close; local additions; offline tests | Module dependencies must be respected |
| Generic `classes/`, `providers/`, `services/` layers | Immediate orientation by technical type | A functionality disperses across folders and `Provider` becomes ambiguous |
| Dynamically loaded plugin framework | Separately installable extensions | Packaging, compatibility and discovery to manage before a concrete case |

Proposal: modular monolith, explicit composition in one place. Reevaluate dynamic plugins only if the need to install independent extensions arises. Modularity does not mean creating a class for every operation.

## Destination layout

It is a growth map, not a list of directories to create immediately.

```text
trading-agent/
├── .agents/skills/                 # Matt Pocock skills and other relevant ones
├── AGENTS.md
├── README.md
├── docs/
│   ├── architecture.md            # this proposal
│   ├── documentation.md           # how to maintain documentation
│   └── research/alpaca-broker.md   # technical research with official sources
├── pyproject.toml                 # when scaffolding begins
├── config/                         # environment-validated settings
├── .env.example                   # secret names, without real values
├── agents/ · analysis/ · brokers/ · data/
├── execution/ · interface/ · storage/ · tools/ · workflows/
│   ├── execution/risk_gate.py     # deterministic veto before broker
│   ├── brokers/                   # account, positions, orders; interchangeable brokers
│   │   ├── interface.py           # Broker contract, independent of SDK
│   │   ├── models.py              # normalized broker data and errors
│   │   └── alpaca.py              # AlpacaBroker, SDK confined here
│   ├── data/                      # acquisition, freshness, rate limit, coordination
│   │   └── providers/             # financial sources and their normalization
│   ├── storage/                   # DB, migrations, repository, dedup and retention
│   ├── analysis/                  # analysis and deterministic calculations
│   │   ├── technical/             # examples of future areas, create only when needed
│   │   ├── fundamentals/
│   │   └── backtesting/
│   ├── tools/                     # capabilities exposed to agents
│   ├── agents/                    # individual agents, schemas, context and prompts
│   │   └── market/                # example of an agent with local prompt
│   ├── workflows/                 # LangGraph topology, triggers and scheduling
│   ├── execution/                 # guardrails, intent log, send/recovery, costs and exits
│   ├── interface/                 # CLI/UI on application contracts
│   ├── config.py                  # parameter and secret reading/validation
│   └── bootstrap.py               # chooses and connects implementations
└── tests/
    ├── brokers/                   # contract behavior and Alpaca mapping
    ├── fakes/                     # offline fakes usable by tests
    └── integration/               # explicit Alpaca paper tests, separate from offline
```

`brokers/` co-locates contract and adapter instead of distributing the same responsibility across layers. The wiki suggests other names (`connectors`, `capabilities`, `orchestration`) but declares them indicative; here they correspond to broker/sources, `analysis` and `workflows`. The `src/` layout and the name `trading_agent` are approved with this layout.

## Rules making the structure modifiable

- Alpaca models do not leave `brokers/alpaca.py`. Callers and tests use project data.
- `brokers` talks to the broker; `execution` decides how to execute an already validated intent, keeps the intent and reconciles outcomes. The broker does not choose investments.
- `data` acquires and normalizes, with DB-first history and live decision-critical with write-through per the wiki. `data/providers` confines the OpenBB SDK: `OpenBBProvider` is the only data adapter and delegates to `data.openbb_gateway.OpenBBGateway`, which exposes the entire OpenBB catalog (all vendors, all commands); both normalize OHLCV into `PriceBar`. OpenBB is the single data layer for every vendor it covers (yfinance included): there are no duplicate direct adapters (Yahoo removed). Agents do not call vendors directly. `storage` persists; it does not call vendor or LLM.
- `analysis` contains analysis complexity; `tools` presents agents a small interface. A complex tool can use an entire analytic package.
- `agents` defines reusable behaviors; `workflows` decides who calls whom, sequence, parallelism and isolated state per ticker/run.
- `bootstrap.py` is the composition point: chooses adapters and tools and passes them to callers. Modules receive dependencies instead of creating hidden external clients.
- Eventual pure numeric functions remain pure functions. Abstract Protocol only where replacing a real implementation is needed, e.g. Alpaca and offline fakes.
- UI and dashboard use application contracts; the database is the persistent hub, not an obligation for every Python call to communicate through SQL.

Examples: adding IBKR modifies `brokers` and composition, not agents; adding a balance sheet analysis modifies `analysis/fundamentals`, the related tool and its registration; changing topology concerns `workflows`, keeping agent contracts unchanged if their inputs/outputs remain the same.

## First Broker slice: reads implemented

## Dashboard read-only

The local dashboard lives in `openbb-ui/` as a replaceable module. The backend serves a responsive UI and read-only HTTP contracts (`/health` and `/api/dashboard`); it does not call vendor directly and does not expose mutations. Documented startup is `./openbb-ui/openbb-ui`, with idempotent health check. Database and OpenBB remain unconnected until the relative read model is implemented.

1. Agree on minimum account, position and order data and the read contract: `get_account()`, `get_positions()`, `get_orders()`.
2. With TDD, offline tests of the same contract with fakes and Alpaca adapter via replaceable client; normalize amounts, currency, identifiers, states and errors without leaking SDK.
3. Optional explicit test on Alpaca paper account for reading, when credentials exist. No order needed for this slice.
4. Separately, add sending and cancellation with uncertain-outcome handling, client-ID search and persistent intent log, before integrating agents.
5. Integrate the project limit + SL/TP policy, reconciliation and guardrails: the presence of an SDK method does not authorize an operation in the strategy.

Open market availability and instrument checks are added when needed for the first order flow. The contract grows for verifiable cases, without replicating the whole SDK. The backend backtest will have to respect the same contracts when its slice arrives.

Alpaca paper trading requires `TradingClient(..., paper=True)` and paper keys; documentation distinguishes TradingClient from the Broker API product. [TradingClient official](https://alpaca.markets/sdks/python/api_reference/trading/trading-client.html), [Trading guide](https://alpaca.markets/sdks/python/trading.html). For constraints and lifecycle see [Alpaca research](research/alpaca-broker.md).

## News and Calendar environment (Runtime & Dashboard)

The News environment extends the single Runtime to centralize ingestion and consultation of financial news and macro and earnings calendars:
- **Supported sources**: Alpaca (with pagination), RSS/Atom (via `RSSNewsProvider` with timeout and `http(s)` URL validation), OpenBB (`company`, `world`, `economy.calendar`, `equity.calendar.earnings` with graceful `unavailable` unavailability handling).
- **Ingestion Job**: run periodically by the Runtime scheduler (`NewsIngestionJob`), deduplicates by URL or title/source, assigns tickers deterministically and registers `news.ingested` on committed events.
- **Usage trace (`news_usage`)**: records interaction types `read` (when an agent reads news via tool), `cited` (citations in messages or dossiers) and `forwarded` (operational forwards by Luca).
- **Commands and API contract**: source management commands (`add_news_source`, `set_news_source_enabled`, `remove_news_source`, `refresh_news`, `forward_news`) with `Idempotency-Key` and `X-Actor`, and read endpoints `/v1/read/news`, `/v1/read/news_item`, `/v1/read/news_sources`, `/v1/read/calendar`.

## Traceability to the wiki

- [Boundaries and sequence](../wiki/system/foundation/codebase-architecture.md), sections "Operating principle", "Package boundaries", "Slice 1".
- [Operating plan](../wiki/artifacts/piano-operativo-trading-agent.md), principles and phases 0–1.
- [Broker and execution](../wiki/system/execution/execution.md), "Exchange — interchangeable brokers".
- [Data and recovery](../wiki/system/data/data-layer.md), freshness and reconciliation.
- [Current decisions](../wiki/system/foundation/decision-log.md), precedence of consolidated decisions over historical references.

Wiki links require both repositories side by side. The layout is approved; the three read-only Broker methods are implemented and described in [brokers.md](brokers.md); strategy, Risk Analyst role and UI are not resolved by this proposal.

## Docker distribution — confirmed requirement

Luca requires the project to be deployable in production with Docker. The Python package must be installable in the image and startable without dependencies on the Mac path or local wiki.

The release must include Dockerfile and reproducible build procedure with locked dependencies; configuration and secrets provided at runtime; persistent data outside the container's ephemeral filesystem; logs on stdout/stderr; unprivileged process and SIGTERM handling with order reconciliation. Paper or live depends only on the configured account credentials (one Runtime per account), not on a separate mode. The database may be a separate service while keeping the application as a modular monolith.

Status of this step: `src/` packaging and `.dockerignore` present. Dockerfile, application command, dependency lock and container validation will arrive with the first executable flow. No image or production deployment is attested by this scaffolding.

## Market proxy and PM gate — 2026-11-02

The market desk can receive a bar from an independent proxy, acquired via the provider with source and timestamp. A single quote does not constitute macro analysis; it is not persisted in this slice. The graph keeps the PM `pending` even if all desks have some evidence: the presence of data is not a synthesis or authorization to trade. The approved path remains intentionally blocked until a real PM review. The audit of pending decisions explicitly indicates that the PM review is missing; possible desk and technical review gaps are indicated as possible, not ascertained.

## Current fundamentals — 2026-11-02

`OpenBBProvider` exposes current market capitalization (metric `market_cap`) with symbol, source and observation instant to the fundamentals desk, served through OpenBB (default vendor `yfinance`, no key); it is a single data point, not a complete fundamental analysis nor a point-in-time series usable for backtest. The cycle rejects observations after `as_of`. Adapter and desk verified offline with fixtures. Specific freshness and persistence not yet verified.

## News and sentiment desk — 2026-11-02

`AlpacaNewsProvider` normalizes headlines with source, URL and date; the provider cycle can pass them to the sentiment desk. News are observations, not a score or sentiment conclusion. Coverage limited to the first 50 news items of the response: pagination, source persistence and LLM synthesis remain open. The Alpaca news feed was queried read-only; the desk connection was verified with simulated client.

## Provider and technical desk — 2026-11-02

`run_provider_research_cycle` acquires bars via the configured provider, persists them and uses the close of the last bar in the requested interval as price and context for the technical review. The test covers simulated provider → SQLite → desk → pending decision → HTTP. It calculates Wilder ATR over 14 periods from bars of a single source, rejecting insufficient history or duplicate timestamps, and replaces the existing ATR in state. It requires an explicit `as_of` and a positive `max_age` threshold, rejecting obsolete bars and future intervals. The threshold is the caller's responsibility; the expected timestamp sequence is also explicitly required and missing bars are rejected. For Alpaca daily bars the sequence can be generated from the Alpaca calendar, using sessions and America/New_York midnight as bar label; the check is verified with simulated calendar. For hourly bars the calendar generates whole labels overlapping the regular session, including early closures and New York timezone; the feed may still include extended-hours data. Label verification with a real IEX feed is punctual, not a guarantee for all providers. No evidence available for other desks. Not ready for automatic trading decisions.

## Desk evidence — 2026-11-02

The technical desk reports name, source, formula version and instant of quantitative evaluations actually present; it does not present generic labels as evidence. This improves traceability but does not autonomously verify source validity nor enable the PM.

The research graph leaves `pending` the decision when desk evidence is missing or technical review is incomplete; a risk veto remains `rejected`. Non-technical desks are still placeholders without provider: this control prevents the graph from presenting them as an approved synthesis, `run_research_cycle` connects the graph to `TradeCycle` only for approved decisions; direct cycle access remains a low-level seam requiring a caller-approved state. Placeholder desks keep the pipeline waiting. Outcomes `pending` and `rejected` are recorded in the decisions repository and readable from the dashboard; they are audits distinct from the order-send decision.

## Paper composition — 2026-11-02

## Shared risk — 2026-11-02

`RiskAnalyst` and `TradeCycle` use the same provisional ATR sizing policy in `execution.risk.size_trade`, avoiding a review on a fixed quantity different from the order. The cycle re-evaluates risk before sending; if portfolio or price change, the decision can change. Parameters remain to be validated in backtest. The offline test traverses review, cycle, SQLite and dashboard HTTP with simulated broker: it does not test an Alpaca order nor a complete provider pipeline.

## First module verification — 2026-10-31

Implemented `Broker` (Protocol), project immutable models and `AlpacaBroker` with `get_account`, `get_positions`, `get_orders`. SDK is confined in `brokers/alpaca.py`; contract has no send or cancel methods. Order reading returns a limited window, with explicit filters and nested legs; it promises neither a complete history nor an atomic snapshot across three requests.

Factories are paper-only; the explicitly injected client remains the caller's responsibility. For SDK 0.44 HTTP timeout, its private session is used only inside the adapter: version pinned `>=0.44,<0.45`, lock 0.44.0 and dedicated regression test. Details, examples and errors in [brokers.md](brokers.md).

Offline suite: 25 tests passed; 1 optional paper test skipped by default. No authenticated verification of Luca's account nor orders sent. It is not a trading runtime nor a Docker deploy validation.
