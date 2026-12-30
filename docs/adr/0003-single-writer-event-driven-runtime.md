# Single Runtime: one always-on process, single DB writer, event-driven

Note: Python and the Telegram bridge are superseded by [ADR 0012](0012-one-language-typescript.md).

The system runs inside a **Runtime**: a single always-on process that owns the DB for writing, the scheduler, the agent cycles, the order flow and the broker connection. CLI, frontend and Telegram bridge are **clients** of the Runtime. They do not build their own Office, do not open the DB and have no broker credentials. They talk to the Runtime through three doors:

- **Commands** typed, validated, audit-registered and idempotent;
- **Reads** (read model);
- **Domain events**, emitted after each commit.

Transport is HTTP for commands and reads and SSE for events (FastAPI), on localhost or the Docker network. Each change writes a row in the same transaction into the append-only `events` table, which serves as audit and source for SSE replay. The DB remains the single source of truth. Runtime in-memory state is only a cache.

Polling is eliminated:

- the scheduler sleeps until the next due time and wakes up early only if an event arrives;
- fills arrive from the Alpaca `trade_updates` stream, with reconciliation at startup and at each reconnection;
- data refresh and retention become due-time jobs.

More broker accounts means one Runtime per account, each with its own DB and port. If the Runtime is down, the CLI fails with a clear message, because there is no offline path. Migration is incremental, in independent slices, on top of the existing Office.

## Discarded alternatives

- **Redis as central layer**: introduces a second source of truth to align with SQLite and one more service to manage, without solving the multi-writer problem. Inside a single process an in-memory cache and an `asyncio`/thread bus suffice. Redis returns to discussion only with multiple processes or multiple machines, behind the same interface.
- **DB watcher** (current state: `Office.run()` every 0.5 s, order sync every 30 s): unnecessary latency and load. External process writes remain unvalidated and without audit.
- **Unix socket / gRPC**: the browser does not speak them, so an HTTP gateway would still be needed for the UI.
- **Multi-account Runtime**: requires `account_id` across the whole schema and per-account risk limits inside a single process. One Runtime per account isolates risk and leaves the schema unchanged.
- **Offline reads from CLI**: a second code path to maintain, for debug-only benefit.
- **Audit only in application log**: not queryable and does not allow the UI to recover events lost after a disconnection.

Decision by Luca, 2026-11-20. Spec: `.scratch/core-runtime/spec.md`. Wiki: `wiki/system/foundation/decision-log.md`, `wiki/system/foundation/architecture.md`.
