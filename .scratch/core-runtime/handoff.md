# Handoff: core runtime (single writer, event-driven) before the frontend

> **Superseded 2026-11-20**: decisions made and design closed. See `docs/adr/0003-single-writer-event-driven-runtime.md`, `spec.md` and `handoff-implementation.md` in this folder.

Repo: `/home/luca/trading-agent`, branch `docs/agent-restart`. Wiki: `/home/luca/trading-agent-wiki`. Reply in English, concise, action before explanation. Commit + push code and wiki at the end of the work.

## Why this handoff exists

The frontend (cockpit) is paused. First a **central layer** is needed that all processes refer to. Today's code doesn't have it, and the work requires deep redesign. The frontend restarts from `/tmp/handoff-trading-agent-frontend.md` and `PRODUCT.md` only when this layer exists.

## What the user wants (their words, synthesized)

- A small layer **resistant to future implementations**: a "central engine" (or cache) that receives inputs from all interfaces (CLI, frontend, Telegram), from all pipelines and from the backend, and **manages reads and writes to the DB itself**.
- The DB remains the **source of truth** (as per the wiki).
- **No periodic watcher processes** that check the DB every N seconds to notice changes.

## Current state (verified in code, commit `803e1c9`)

- **Aligned with the wiki only halfway.** `wiki/system/foundation/architecture.md` says "DB as central hub, single source of truth". The DB is the source of truth, but it is also the only channel between processes and there is no application layer in front of the DB.
- **Each process is an entire engine.** Every CLI command (`interface/cli.py`) calls `bootstrap.build_office()`: creates a full `Office`, with broker and LLM clients, and writes directly to the DB (`office.db.append_message`, `enqueue_scheduled_task`, `order_flow.approve`, `halt.halt`).
- **Many modules write to the DB:** `bootstrap.py`, `data/cache.py`, `data/refresh.py`, `tools/environment.py`, `workflows/office.py`, `workflows/cycle.py`, `execution/order_flow.py`, `execution/trade_manager.py`, `storage/retention.py`, `storage/registry.py`. `storage/office_db.py` has 53 methods and opens a shared sqlite3 connection in WAL mode.
- **Polling everywhere:**
  - `Office.run()` (`workflows/office.py:646`) queries the DB every **0.5 s** (`due_scheduled_tasks`) to notice tasks, including ones inserted by other processes (CLI).
  - `order_flow.sync_broker_orders()` queries Alpaca every **30 s**: there is no `trade_updates` stream.
  - `refresh_data` (every hour) and `run_retention` (every week) are scheduled jobs, not watchers: they can stay, but must be moved to the deadline-based scheduler.
- **No HTTP API.** `docs/dashboard.md` is obsolete: it cites `scripts/`, removed in `384362b`.
- The wiki (`wiki/system/interface/frontend-module.md`) already asks for "stable application contracts, not direct access to scattered internal repositories", with server-side validation, audit and distinct confirmations for actions touching capital. Today's code does not respect this.

## Proposed direction (to discuss with the user, not decided)

1. **Core service single-process, single DB writer.** It is the only process that opens `OfficeDB` for writing. Contains scheduler, cycles, order flow and broker. Exposes:
   - typed **Command** (approve/reject order, halt/resume, say, task, watchlist, config), validated and with audit;
   - **Query** (read model: portfolio, orders, trades, cycles, chats, inbox, health);
   - **Events** (stream of domain events emitted after each commit).
2. **In-process event bus** instead of polling: each write emits an event after the commit. The scheduler wakes up at the next `due_ts`, or immediately when an event `task_enqueued` arrives, instead of running every 0.5 s.
3. **Transport to clients**: HTTP (FastAPI) for commands and queries, SSE or WebSocket for events. CLI, frontend and Telegram bridge become **thin clients** of the core, without their own `Office` and without broker credentials.
4. **Broker**: Alpaca `trade_updates` stream for fills and cancellations, with reconciliation at startup and reconnection instead of the sync every 30 s.
5. **"Cache"**: warm state in memory in the core (portfolio, halt, prices) is read through the core. The DB remains the persistent truth; the cache is never a source of truth.

## Open decisions (to make with the user, not delegate)

- Does the core expose HTTP+SSE on localhost/Docker, or another IPC (Unix socket, gRPC)?
- Must the CLI work with the core off (read-only offline mode on the DB) or fail?
- Multi-account broker: the user wants multiple selectable accounts. One core per account, or one multi-account core (account as a dimension of orders, portfolio and cycles)? Affects the DB schema.
- Audit: append-only events/commands table (event log), or only application log?
- Migration: incremental refactor (first command/query facade over `Office`, then the bus, then the clients) or boundary rewrite?

## Suggested next steps

1. Re-read this direction with the user: skill `grilling` or `codebase-design` (deep module, seam vocabulary).
2. Register the decision as ADR (skill `domain-modeling`) and in the wiki (`wiki/system/foundation/decision-log.md`, `architecture.md`).
3. Write a short spec in `.scratch/core-runtime/spec.md`: command/query/event interfaces and migration plan.
4. Implement test-first (skill `tdd`), starting from the command/query facade and replacing the scheduler polling.
5. Update `docs/architecture.md`, `docs/office-engine.md`, `docs/dashboard.md`, `README.md`.
6. Then resume the frontend: `/impeccable shape cockpit`, with the read model and core events as data source.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources, `graphify update .` after code changes.
- Ignore `openbb-ui/` and `telegram-claude/` (subprojects).
- Delegations `claude -p`: only model `my-combo`, never `free`.
- `PRODUCT.md` is confirmed and committed: dark theme only, selectable broker accounts, no paper/live mode in UI. `docs/frontend.md:21` still says "Clearly distinguish paper and live trading": to be corrected (pending user's ok).
- Do not commit `data/trading-agent.db*`, `nohup.out`, `.serena/`, `graphify-out/`, `frontend/tsconfig.tsbuildinfo`.
