# Core Runtime Implementation Report (S1–S8) and Review Corrections (R1–R12)

**Date**: 2026-11-20  
**Reference**: `.scratch/core-runtime/spec.md`, `.scratch/core-runtime/review.md`, [ADR 0003](docs/adr/0003-single-writer-event-driven-runtime.md)  
**Branch**: `docs/agent-restart`  
**Outcome**: 336 offline tests passed, 2 skipped; ruff without errors. No real Alpaca verification in this session.

---

## 1. Implementation slice status (S1–S8)

All slices foreseen by the spec were implemented with a TDD (test-first) approach, leaving the suite green at every step:

| Slice | Title | Commit | Description and Verifications |
|---|---|---|---|
| **S1** | Event log + in-process bus | `7ec2ce3` | `events` table (migration 002 in SQLite), re-entrant transactional `on_commit` hooks in `OfficeDB.transaction()`, append-only `EventLog` and `EventBus` with queues and synchronous listeners. Verified by `tests/runtime/test_events.py`. |
| **S2** | In-process commands/reads facade | `1b9668c` | Typed pydantic commands (`runtime/commands.py`), handlers with serialization and idempotency on `command.accepted` (`runtime/handlers.py`), read model DTO with SQLite `mode=ro` (`runtime/queries.py`). `Say`→PM rule moved to the domain layer. Verified by `tests/runtime/test_commands.py` and `test_queries.py`. |
| **S3** | Event-driven scheduler and jobs | `cae6b52` | Zero-polling event-driven loop based on `min(next_due_ts(), min(job.next_run()))` and abstract `Waiter` woken by domain events (`task.enqueued`, `task.failed`, `halt.changed`, `runtime.stopped`). Job registry: `data_refresh`, `retention`, `market_analyst_fixed`, `expire_pending`, `release_queued`. Removed `Office.run(poll_interval)`. Verified by `tests/runtime/test_scheduler.py`. |
| **S4** | Events from internal processes | `4145b42` | `event_log` injection in `SystemHalt` (`halt.changed`), `OrderFlow` (`order.created/approved/rejected`), `TradeManager` (`trade.opened/closed`), `Office` (`task.delivered`, `cycle.opened`), `CycleRunner` (`cycle.closed`). Verified by `tests/runtime/test_internal_events.py`. |
| **S5** | HTTP transport, SSE and single-writer lock | `5618bec` | FastAPI app (`runtime/http.py`) with routes `/v1/health`, `/v1/commands/{name}`, `/v1/read/{name}`, `/v1/events` (SSE with replay from `Last-Event-ID`/`?after=` and keepalive `: ping`). Bearer authentication mandatory on non-loopback bind. Exclusive OS `<db>.lock` via `fcntl.flock` against concurrent instances. Verified by `tests/runtime/test_http.py`. |
| **S6** | Thin CLI client | `dbb5c4a` | `interface/cli.py` migrated to pure HTTP client on `RuntimeClient` (`interface/client.py`). With Runtime offline the CLI exits cleanly with code 2 and an explanatory message. Removed all `build_office` or `OfficeDB` imports in `interface/`. Verified by `tests/interface/test_cli.py` and `test_client.py`. |
| **S7** | Broker stream and TradeManager | `c8dba50` | `AlpacaTradeUpdateStream` in background thread. `OrderFlow.apply_broker_update` handles entry fill (`trade.opened`) and TP/SL exit (`trade.closed`) connected to `TradeManager`. Broker reconciliation on startup and reconnect. Removed `order_sync_interval`. Verified by `tests/execution/test_broker_stream.py`. |
| **S8** | Docker, docs and wiki alignment | `5639a72` | Updated `compose.engine.yaml` with healthcheck on `/v1/health` and port 8765. Updated `Dockerfile.engine`, `docs/architecture.md`, `docs/office-engine.md`, `docs/dashboard.md`, `README.md`. Adjacent wiki synchronized (`hot-cache.md`, `log.md`, `implementation-status.md`, `project-board.md`). |

---

## 2. Architectural choices and deviations from the spec

1. **Broker stream placement and abstraction (`runtime/broker_stream.py`)**:
   - Compliant with spec §8 and §13, defined the `BrokerUpdateStream` protocol and `AlpacaTradeUpdateStream` adapter in `runtime/broker_stream.py`.
   - `execution/alpaca_stream.py` re-imports and re-exports the classes to maintain full backward compatibility without duplication.
2. **Transaction isolation and network calls (2-phase submit)**:
   - `Runtime.execute` no longer wraps the entire handler in a single immediate SQLite transaction. Local writes occur in dedicated transactions before and after the external network call to the broker.
   - Before submit the local state becomes `submitting` with `client_order_id`; the network operates outside the transaction. On error the outcome remains uncertain in `submitting`: reconciliation looks up the broker by `client_order_id`, without resubmitting. Even a certain rejection remains awaiting reconciliation, because the broker contract does not distinguish definitive errors.
3. **`RefreshData` asynchronous with HTTP 202**:
   - Compliant with spec §5, `RefreshData` delegates data prefetch to a background worker thread and responds immediately 202 with `{"status": "accepted"}`. At download completion, the worker emits the `data.refreshed` event on the bus and event log.
4. **Job persistence based on Event Log**:
   - Instead of adding a SQL table, `_get_last_run` and `_record_job_run` use the existing append-only log, reading `job.ran` events with subject `job:<name>`.

---

## 3. Review corrections (R1–R12)

All problems identified in the review (`.scratch/core-runtime/review.md`) were addressed with a TDD approach (test that fails first and passes after the fix):

| Problem | Title | Commit | Choices made and Verifications |
|---|---|---|---|
| **R1** | Stream configuration and reconciliation at startup | `3e028f0` | Centralized credential reading (`ALPACA_API_KEY`, `ALPACA_SECRET_KEY`, `ALPACA_TRADING_URL`) via `get_alpaca_credentials()`. Forced execution of `reconcile_broker()` at Runtime startup even without stream. `HealthDTO` exposes `broker_configured` and stream status. Verified by `tests/runtime/test_r1_broker_config_startup.py`. |
| **R2** | Broker network calls outside the DB transaction | `3e60b01`, `9f0655d` | Two-phase submit; ambiguous error kept in `submitting` and lookup by `client_order_id`. Smoke: broker accepts, response times out and reconciliation finds the order. `RefreshData` responds 202 and emits `data.refreshed` subsequently. |
| **R3** | Alpaca stream robustness and reconnection | `d04cb41` | Added reconnection loop with exponential backoff in `AlpacaTradeUpdateStream`. Reconciliation callback execution at every (re)connection. Real `connected` property and `paper` calculation from trading URL. Verified by `tests/runtime/test_r3_stream_robustness.py`. |
| **R4** | Trade creation from offline reconciliation | `4e9d03f` | `sync_broker_orders` routes detected fills through `apply_broker_update`, generating `trade.opened` and records in `trades` for orders executed while Runtime was off. Comparison with broker positions to close trades whose TP/SL triggered offline (`trade.closed`). Verified by `tests/execution/test_r4_reconciliation_trades.py`. |
| **R5** | Real job deadlines and execution persistence | `28d399f` | Removed fixed timers: `expire_pending` calculates the minimum deadline of pending orders (or None if absent), `release_queued` wakes at the next broker market opening (or None if absent), `market_analyst_fixed` targets the next premarket session. `last_run` persisted via `job.ran` events. Verified by `tests/runtime/test_r5_job_deadlines_persistence.py`. |
| **R6** | Duplicate event elimination | `bcd5521` | Removed duplicate emission of `halt.changed`, `order.approved` and `order.rejected` from HTTP/command handlers: the event is generated exclusively by the domain layer (`SystemHalt`, `OrderFlow`). Verified by `tests/runtime/test_r6_no_duplicate_events.py`. |
| **R7** | Risk Gate re-run at order approval | `099385c` | `handle_approve_order` builds a fresh `RiskGateContext` via `office.build_risk_gate_context()`. Fixed falsy default bug on `cash == 0`. Verified by `tests/runtime/test_r7_riskgate_on_approval.py`. |
| **R8** | SSE subscribe-before-replay and async bridge | `6cd04de` | Subscription to the bus before historical replay with ID deduplication (no time gaps). Async bridge `loop.call_soon_threadsafe` + `asyncio.Queue` without blocked threads. Connection close on queue overflow to force client replay. Verified by `tests/runtime/test_r8_sse_robustness.py`. |
| **R9** | Scheduler busy-loop prevention | `c083239` | If `run_once()` does not deliver tasks and the next deadline is in the past (undeliverable task or cursor-filtered), the scheduler applies a minimum backoff of 1.0s avoiding waking at 0.0s in a busy loop. Verified by `tests/runtime/test_r9_scheduler_busy_loop.py`. |
| **R10** | Anticipated process lock and residual log removal | `346803a` | OS `<db>.db.lock` acquisition in `interface/cli.py` before building the Office or migrating the DB; clean exit with code 1 and error message without traceback. Removed `(poll interval: 0.5s)` wording. Verified by `tests/interface/test_r10_early_lock_and_poll_log.py`. |
| **R11** | CLI confirmations, message author and HMAC token | `a9eddcf` | Added `-y`/`--yes` flag and interactive confirmation request for `halt`, `resume` and `orders approve`. Command `Say` records author as `user` (actor `cli` in the event). Read endpoints migrated to synchronous `def` functions in threadpool. Token comparison with `hmac.compare_digest`. Verified by `tests/interface/test_r11_cli_confirmation_and_author.py`. |
| **R12** | BrokerUpdateStream protocol and report completion | `cbbcac5` | Formalization of the `BrokerUpdateStream` protocol and `FakeBrokerStream` compliance; commit hash correction and choices/deviations documentation. |

---

## 4. Final compliance verification (§13 DoD and review verification)

1. **Complete test suite**:
   - `uv run pytest`: **336 passed**, 0 failed, 2 skipped in 14.40s.
   - `uv run ruff check .`: **0 issues**.
2. **Architectural rules**:
   - No import of `OfficeDB` or `build_office` outside `runtime/` and bootstrap tests.
   - `poll_interval` and `order_sync_interval` completely removed from operational code.
   - Broker stream protected and isolated; reconciliation centralized at startup and reconnect.
3. **Repository and documentation**:
   - Repository `trading-agent` clean and synchronized with `origin/docs/agent-restart`.
   - Repository `trading-agent-wiki` clean and synchronized with `origin/main`.

## 5. Second round

| Item | Commit | Choice and verification |
|---|---|---|
| N1 | `0cc261a`, `7ba4e89` | Reconciliation reads `qty` from `SafeBrokerReader` without closing Trades with open position. If position missing, uses only the actual price of a linked bracket leg (Alpaca `nested=True` request); otherwise `reconciled_unknown`, null price and Inbox warning. If position reading fails, does not close Trades. |
| N2 | `356f9d0`, `f296161` | After a send error immediately looks up the order by `client_order_id`. An ambiguous error remains `submitting` if the lookup does not find it; only a structured and definitive 4xx response produces `rejected`. |
| N3 | `c285308` | Local effect and audit share the transaction; the test forces an audit error and verifies rollback. Approval, halt, reconciliation and refresh maintain separate transactions to not hold the SQLite lock during external I/O. |
| N4 | `b7df168` | `order.created` and `order.status_changed` wake the scheduler; regressions verified on both events. |
| N5 | — | Postponed: need to share deliverable task selection between Office and scheduler without skipping ready tasks. The 1-s backoff remains. |
| N6 | `23e23cc` | CLI and bootstrap share the canonical path, also with a symlink. A custom `runtime_factory` must still respect the configured path. |

Offline verification: 350 tests passed, 2 skipped, Ruff clean. No real Alpaca test.
