# Spec — Unique Runtime (single writer, event-driven)

Status: **design approved by Luca on 2026-11-20, not implemented**. Decision: `docs/adr/0003-single-writer-event-driven-runtime.md`. Code base: branch `docs/agent-restart`, commit `6d228b3`.

## 1. Objective

A single process, the **Runtime**, is always on, unique DB writer and unique holder of broker credentials. CLI, frontend and Telegram bridge become thin clients using three doors: Commands, Reads and Events. Periodic watchers are eliminated: the 0.5 s scheduler and the 30 s order sync.

```
 CLI ─┐                       ┌─────────────── RUNTIME (unique process) ──────────────┐
 UI  ─┼── HTTP: commands ────► │ Runtime.execute → handler → DB (tx) + row in events  │
 Tg  ─┘   HTTP: reads    ───► │ Runtime.query   → read-only DB connection             │
    ▲                          │ EventBus ◄── after-commit                             │
    └──── SSE /events ◄────────│ Scheduler (sleeps until deadline / event)             │
                               │ Office (cycles) · OrderFlow · TradeManager            │
                               │ BrokerStream (Alpaca trade_updates)                   │
                               └───────────────────────────────┬───────────────────────┘
                                                         SQLite WAL (truth)
```

## 2. Decisions made (Luca, 2026-11-20)

| Theme | Choice |
|---|---|
| Transport | HTTP (FastAPI) for commands and reads, SSE for events |
| CLI with Runtime off | Fails with a clear message; no offline mode |
| Multi-account | One Runtime per account: own DB, port and container; invariant schema |
| Audit | Append-only `events` table in DB, written in the same transaction as the change |
| Migration | Incremental, independent tested slices, over the existing Office |
| Cache/Redis | No Redis. Warm state in memory in the Runtime, never a source of truth |

## 3. Current state (verified in code, `6d228b3`)

- **Every CLI command builds a full Office** (`interface/cli.py` → `bootstrap.build_office()`) and writes directly to the DB. Part of the domain logic is in the CLI: `say` to the PM also enqueues a Scheduled task (`interface/cli.py:74-102`).
- **Polling**: `Office.run()` (`workflows/office.py:646`) runs `run_once()` every 0.5 s; in the same loop `sync_broker_orders()` runs every 30 s, `refresh_data()` every hour and `run_retention()` every week.
- **DB**: `storage/office_db.py` uses a single `sqlite3` connection in WAL, with `check_same_thread=False`, `RLock` and `transaction()` (`BEGIN IMMEDIATE`). Writes outside `transaction()` go in autocommit.
- **Functions never called in production** (verified with grep): `TradeManager.record_entry_fill`, `record_exit_fill`, `on_price`, `OrderFlow.expire_pending`, `release_queued`, `Office.ingest_external_alert`. Today fills do not become Trades, pending orders do not expire and queued ones do not start at market open. This spec connects four of them (§7, §8); `on_price` and Alert sources remain out of scope (§11).
- **Dependencies**: `pyproject.toml` does not include FastAPI, uvicorn or httpx.
- **Docker**: `compose.engine.yaml` starts an `engine` service without an exposed port.

## 4. Modules (new `runtime/` package)

Small interfaces, deep implementation. Names are binding; internal details are free.

| Module | Interface | Responsibility |
|---|---|---|
| `runtime/events.py` | `Event`, `EventLog.append(type, subject, payload, actor, command_id=None) -> Event`, `EventLog.since(after_id, limit) -> list[Event]`, `EventBus.subscribe() -> Subscription`, `EventBus.publish(event)` | `events` table, after-commit notification, thread-safe in-process fan-out |
| `runtime/commands.py` | Pydantic command models (§5) and `CommandResult` | Input validation; no logic |
| `runtime/handlers.py` | One handler per command: `(ctx, cmd) -> CommandResult` | Domain logic, including that moved from the CLI; uses Office, OrderFlow, Halt and OfficeDB |
| `runtime/queries.py` | `ReadModel` with one read method (§6) | Reads on a read-only connection (`file:…?mode=ro`, one per thread); returns serializable DTOs |
| `runtime/scheduler.py` | `Scheduler(clock, waiter, jobs, …)`, `.run()`, `.stop()`, `.wake()` | Trigger engine without polling (§7) |
| `runtime/jobs.py` | `Job(name, next_run(now) -> datetime \| None, run(now))` | Deadline jobs (§7) |
| `runtime/broker_stream.py` | `BrokerUpdateStream` protocol with `run(on_update, on_connect)`; Alpaca adapter and fake | `trade_updates` stream and reconciliation (§8) |
| `runtime/core.py` | `Runtime.start()`, `.stop()`, `.execute(cmd, actor, command_id) -> CommandResult`, `.read: ReadModel`, `.subscribe(after_id) -> Iterator[Event]` | Composition, single-writer lock, thread lifecycle |
| `runtime/http.py` | `create_app(runtime) -> FastAPI` | Transport (§9); no logic |
| `interface/client.py` | `RuntimeClient(base_url, token)`, `RuntimeUnavailable` | HTTP client used by CLI and, in the future, by Telegram |

**Seam rule:** clients know only `RuntimeClient`, or HTTP for the UI. Only `runtime/core.py` creates `OfficeDB` for writing. `bootstrap.build_office()` remains the internal dependencies factory, called only by `Runtime`.

## 5. Commands

Every command has a `command_id` (UUID generated by the client) and an `actor` (`cli`, `ui`, `telegram`, `scheduler`, `broker`, `runtime`). `execute` works like this:

1. validates the model; on failure writes `command.rejected` and returns a 422 error;
2. **idempotency**: if `command_id` already exists, returns the saved result without executing again;
3. runs the handler; as much as possible, writes and events are in a single transaction;
4. writes `command.accepted`, with the result in the payload, in the same transaction.

A domain error (e.g. an order not pending) is an `ok=false` result with the reasons, not an exception, and is recorded as `command.rejected`.

| Command | Fields | Notes |
|---|---|---|
| `EnqueueTask` | `agent`, `ticker`, `reason`, `when_ts?` | Ex `trading-agent task`; `task.enqueued` event |
| `Say` | `agent`, `chat`, `text` | Ex `say`. The "message to PM ⇒ Scheduled task" rule moves to the handler; `message.appended` (+ `task.enqueued`) events |
| `AddWatchlist` / `RemoveWatchlist` | `ticker`, `note?` | `watchlist.changed` |
| `ApproveOrder` | `order_id`, `confirm: Literal[True]` | **Touches capital**: without `confirm=true` → 422. Re-runs the Risk Gate (existing behavior) |
| `RejectOrder` | `order_id`, `reason` | `order.rejected` |
| `Halt` | `cancel_open: bool = True`, `confirm: Literal[True]` | `halt.changed` |
| `Resume` | `confirm: Literal[True]` | `halt.changed` |
| `ReconcileBroker` | — | Ex `orders sync` + `portfolio sync`: manual reconciliation of orders and portfolio |
| `RefreshData` | `kinds?`, `force` | Asynchronous: immediate `accepted` response, result with the `data.refreshed` event |
| `MarkInboxRead` | `item_id` | `inbox.changed` |
| `IngestAlert` | `ticker`, `source`, `reason`, `data` | Seam for future Alert sources; calls `Office.ingest_external_alert` |

`config check` **is not** a command: it only reads env and settings and stays local in the CLI, without DB and without Office, because it is needed precisely when the Runtime does not start.

## 6. Reads (read model)

Serializable Pydantic DTOs, one read per method, all paginated where needed:

`health()` (account label, Runtime version, halt, broker stream state, next scheduler deadline, DB size, `last_event_id`) · `portfolio()` (last snapshot) · `orders(status?, limit)` · `order(id)` (with `order_events`) · `trades(status?, ticker?, limit)` · `cycles(ticker?, status?, limit)` · `cycle(id)` (with messages) · `chat(agent, topic, limit)` · `ticker_state(ticker)` · `watchlist()` · `inbox(unread_only, limit)` · `scheduled_tasks(status?, limit)`.

SQL queries today inside the CLI (`cycles list/show`, `chat show`, `orders list`, `trades list`) move here, and the CLI only formats them.

## 7. Events, bus and scheduler

### `events` table (new migration in `OfficeDB._migrate`)

```sql
CREATE TABLE events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL,
  type       TEXT NOT NULL,
  actor      TEXT NOT NULL,
  subject    TEXT,              -- e.g. 'order:12', 'ticker:AAPL', 'cycle:7'
  command_id TEXT,
  payload    TEXT NOT NULL      -- JSON
);
CREATE INDEX events_type_ts ON events(type, ts);
CREATE UNIQUE INDEX events_command_once ON events(command_id)
  WHERE command_id IS NOT NULL AND type = 'command.accepted';
```

Append-only: no UPDATE or DELETE, and retention does not touch this table in the MVP.

### Emission rule

`EventLog.append` inserts the row. Inside `OfficeDB.transaction()` the bus notification is registered with an `on_commit` hook, to be added to `OfficeDB`, and starts only after the commit; a rollback discards it. Outside a transaction (autocommit) the notification starts immediately after the insert. No event is published for an uncommitted write.

### Event catalog

`command.accepted` · `command.rejected` · `task.enqueued` · `task.delivered` · `task.failed` · `task.merged` · `message.appended` · `cycle.opened` · `cycle.closed` · `ticker_state.changed` · `watchlist.changed` · `order.created` (pending/queued) · `order.approved` · `order.rejected` · `order.submitted` · `order.status_changed` · `order.expired` · `trade.opened` · `trade.closed` · `portfolio.synced` · `halt.changed` · `inbox.added` · `inbox.changed` · `data.refreshed` · `runtime.started` · `runtime.stopped` · `broker_stream.connected` · `broker_stream.disconnected`.

Internal process events (Office, OrderFlow, TradeManager, Halt) go through an `EventLog` injected in constructors, optional with default no-op to not break existing tests.

### Poll-free scheduler

```
loop:
  if halted: wait without timeout for a wake (halt.changed / stop)
  run expired work: existing run_once() + expired jobs
  next = min(db.next_due_ts(), min(job.next_run(now)))
  waiter.wait(timeout = next - now, or None if nothing)
```

- `OfficeDB.next_due_ts()` is a new method: `MIN(COALESCE(next_attempt_ts, when_ts))` on `pending` tasks.
- **Wake**: the events `task.enqueued`, `task.failed` (retry), `halt.changed` and `stop()` call `scheduler.wake()`. No periodic safety timeout.
- `Waiter` is abstract (`threading.Event` in production, fake in tests) and the `clock` is injected: tests never sleep.
- **Deadline jobs** (`runtime/jobs.py`), replacing intervals in `Office.run`:
  - `data_refresh`: every hour;
  - `retention`: weekly, followed by `check_db_size`, today called at every `run_once`;
  - `market_analyst_fixed`: at the next fixed activation, today `ensure_fixed_market_analyst_activations` at every pass;
  - `expire_pending`: at the first deadline of a pending order;
  - `release_queued`: at the next market opening, from the broker clock.
- `Office.run(poll_interval)` is removed and `trading-agent run` starts the Runtime.

## 8. Broker: stream instead of sync

- `AlpacaTradeUpdateStream` uses `alpaca.trading.stream.TradingStream` of alpaca-py 0.44 (`paper=True` from config) and `subscribe_trade_updates`, in a dedicated thread.
- Every update calls a new method, `OrderFlow.apply_broker_update(update)`, which:
  - updates order state, writes the `order_event` and emits `order.status_changed`;
  - connects the `TradeManager`: the entry leg fill calls `record_entry_fill` (`trade.opened`), the take profit or stop loss fill calls `record_exit_fill` (`trade.closed`);
  - handles `canceled`, `expired`, `rejected`, `replaced` and `partial_fill` according to `_BROKER_STATUS_MAP`.
- If the same update arrives twice, the result does not change (idempotency on `broker_order_id` + `event` + `timestamp`).
- **Reconciliation** at startup and at every `on_connect` (reconnection): existing `sync_broker_orders()` and portfolio sync. The every-30-s loop disappears.
- The fake stream for tests is in `tests/fakes/`. The real test remains optional with the `integration` marker.

## 9. HTTP + SSE transport

- `POST /v1/commands/{name}` with body = command and headers `Idempotency-Key: <command_id>` and `X-Actor`. Responds 200 with the `CommandResult`, 202 for `RefreshData`, 422 for invalid input, 409 for a domain conflict if useful, 503 if the Runtime is shutting down.
- `GET /v1/read/{name}?…` for §6 reads.
- `GET /v1/events` (SSE): every message has `id: <events.id>`, `event: <type>`, `data: <json>`. With the `Last-Event-ID` header or the `?after=` parameter the server first sends the replay from `EventLog.since`, then the live stream. A keep-alive `: ping` every 15 s serves only the HTTP connection, it does not check the DB.
- `GET /v1/health`: is `ReadModel.health()`; also used by the Docker healthcheck.
- **Bind**: `127.0.0.1:8765` by default (`TRADING_AGENT_API_HOST`, `TRADING_AGENT_API_PORT`). With `TRADING_AGENT_API_TOKEN` set, all endpoints require `Authorization: Bearer`; the token is mandatory if the bind is not loopback.
- **Concurrency**: uvicorn on the main thread. Sync endpoints run in FastAPI's threadpool and call `Runtime.execute`, serialized by the `OfficeDB` lock and a commands lock. Scheduler, cycle workers (`max_parallel` existing) and broker stream run in their own threads. SSE acts as a bridge from the bus to clients with `loop.call_soon_threadsafe` and a per-client queue, limited: if a client is too slow its connection is closed and it resumes with replay.
- **Single writer**: at startup the Runtime takes an exclusive lock, `fcntl.flock` on `<db>.lock`; a second `run` on the same DB fails immediately.
- **New dependencies**: `fastapi`, `uvicorn`, `httpx` (CLI client and `TestClient`). Versions locked in `uv.lock`.

## 10. Clients

- **CLI** (`interface/cli.py`): all commands except `run` and `config check` use `RuntimeClient`. Address from `--runtime URL` or `TRADING_AGENT_RUNTIME_URL`, default `http://127.0.0.1:8765`. If it does not respond, the CLI exits with code 2 and the message `Runtime not active on <url>: start it with 'trading-agent run' (or docker compose up).` Output and flags remain as today.
- **Frontend**: out of this work. Uses the same routes, and the `/v1/events` stream feeds the cockpit. Account selection is Runtime URL selection.
- **Telegram** (`telegram-claude/`, subproject): out of this work. The contract is `RuntimeClient`.

## 11. Out of scope

Frontend, Telegram bridge migration, multi-account Runtime, PostgreSQL, Redis. Trailing stop and price/earnings Alerts are decided (2026-11-20) but form the **S9** slice (§14): a subsequent goal, to start after the S1–S8 review.

## 12. Migration plan (slices)

Every slice starts test-first, leaves the suite green and has its own commit. Order is binding only where indicated.

| # | Slice | Acceptance (test) |
|---|---|---|
| S1 | **Event log + bus**: `events` migration, `on_commit` hook in `OfficeDB`, `EventLog`, `EventBus` | Event visible to subscribers only after commit; rollback ⇒ no event and no row; `since(after_id)` returns correct order; fan-out to N subscribers from different threads |
| S2 | **Commands/reads facade** in-process (`Runtime.execute`, `ReadModel`), over existing Office/OrderFlow. Depends on S1 | One test per command, with the same behaviors as `tests/interface/test_cli.py`; idempotency (repeated `command_id` ⇒ a single effect); `ApproveOrder` without `confirm` ⇒ rejected and recorded; `command.accepted`/`rejected` in the same tx; `Say`→PM rule moved to the handler |
| S3 | **Event-driven scheduler** + job. Depends on S1 | With clock and waiter fake: no wake-up without events or deadlines; `EnqueueTask` wakes immediately; exact wake at `when_ts`; halt blocks until `Resume`; retry of a failed task at its `next_attempt_ts`; jobs run at their deadline; `Office.run`/`poll_interval` removed |
| S4 | **Events from internal processes** (Office, OrderFlow, Halt, inbox, portfolio). Depends on S1 | A smoke cycle (`tests/integration/test_office_smoke.py`) produces the expected sequence `cycle.opened … cycle.closed`, `order.created` |
| S5 | **HTTP + SSE + single-writer lock**; `trading-agent run` starts the Runtime. Depends on S2–S4 | `TestClient`: commands and reads routes; SSE replay from `Last-Event-ID` then live; token mandatory outside loopback; second Runtime on same DB rejected |
| S6 | **Thin CLI client**. Depends on S5 | `test_cli.py` rewritten against an in-process Runtime via `TestClient`/httpx transport; Runtime off ⇒ exit 2 with message; no `build_office` import in `interface/` |
| S7 | **Broker stream** + `apply_broker_update` + TradeManager link + reconciliation + `expire_pending`/`release_queued` jobs. Depends on S1, S3 | Fake stream: entry fill ⇒ open Trade; TP/SL fill ⇒ closed Trade; idempotent duplicate updates; reconnection runs reconciliation; `order_sync_interval` removed |
| S8 | **Docker and documentation** | `compose.engine.yaml`: port `127.0.0.1:8765:8765` and healthcheck on `/v1/health`. Updated `docs/architecture.md`, `docs/office-engine.md`, `docs/dashboard.md` (rewritten as Runtime API), `README.md`, wiki (log, board, hot-cache, implementation-status) |

## 13. Definition of done

- `uv run pytest` green and `uv run ruff check .` clean.
- `grep` confirms that outside `runtime/` and tests no module creates `OfficeDB` or calls `build_office`, and that `poll_interval`, `order_sync_interval` and `sync_broker_orders` appear only in reconciliation.
- Local smoke with fake or paper broker: `trading-agent run` in one terminal; `curl -N localhost:8765/v1/events` in another; `trading-agent say portfolio_manager AAPL "hello"` produces `command.accepted`, `message.appended` and `task.enqueued` on the stream, and the task starts without waiting.
- Documentation and wiki updated as in S8, with the distinction between what is implemented and what is verified.

## 14. S9 — Bar deadlines: trailing stop and Alerts (subsequent goal)

Decisions by Luca, 2026-11-20. **Not part of the S1–S8 goal.** This slice starts after the review and depends on S1, S3 and S7.

### Global timeframe

- New `bar_timeframe` field in `OfficeSettings`, `[market]` section of `config/office.toml`. Default `"1h"`, allowed values: those of `data/providers/alpaca_market_data.py::_INTERVALS` (`1m`, `5m`, `15m`, `1h`, `1d`). Startup validation rejects any other value.
- **Applies to the whole project**: replaces every `interval="1d"` default that today denotes the operating bar:
  - `ohlcv` tool default (`tools/schemas.py`, `tools/environment.py`);
  - data refresh (`data/refresh.py`);
  - reads of cache in `bootstrap.py`;
  - bars used by trailing and Alerts;
  - **ATR14 of the Order Draft and of trailing** (`tools/environment.py:984` and similar), by explicit Luca decision.
- Only daily references remain, those that are by definition daily: previous session close, opening gap, downsampling and retention.
- **Consequence to handle**: with `1h` the ATR is about 1/3–1/4 of the daily one, so stops and TPs tighten and size grows at the same risk (1%). Default coefficients (`k_stop`, `k_tp`, `k_entry`, `k_trail_act` = 1.5, `k_trail` = 1.0) must be **retuned before using real orders**. Meanwhile they remain unchanged and the report must flag it as an open risk. Retuning is a strategy decision (Luca/Salvatore, backtest), not implementation.

### `bar_close` job (no stream)

- Deadline job in the S3 registry. `next_run` is the next `bar_timeframe` bar close during the regular session, plus a small configurable margin (`bar_close_delay_s`, default 60) for data availability. Uses the broker calendar (`workflows/market_calendar.py`). Outside session it does not run.
- At every execution it downloads with **one multi-symbol REST call** the closed bars of **open positions and watchlist** (Alpaca Basic: 200 calls per minute, no 30-symbol limit because it is not a stream), saves them to cache as today, then:
  1. **trailing**: for every open Trade calls `TradeManager.on_price(ticker, close, atr)`, with ATR14 on `bar_timeframe`. If the stop changes, `modify_stop` to the broker and `trade.stop_moved` event. The bracket SL remains the real-time protection on the broker side;
  2. **price Alerts**: evaluates the conditions below and, for each Alert, runs the `IngestAlert` command with actor `scheduler`. If the ticker is already under analysis, the Alert enters as a cycle message (rule Q31 already in force).
- `bars.closed` event with the list of symbols and the bar timestamp.

### Price Alert conditions (all active, thresholds in `[alerts]` of `office.toml`)

| Condition | Rule | Default |
|---|---|---|
| Movement | \|bar close − previous session close\| ≥ `k_move`·ATR14 | `k_move = 2.0` |
| Abnormal volume | bar volume ≥ `k_volume` × average volume of the same hourly band in the last `volume_lookback` sessions | `k_volume = 2.0`, `volume_lookback = 20` |
| Thesis levels | close touches the proposed entry in a still-valid auto-deferral, or within `k_level`·ATR14 of SL or TP of an open position | `k_level = 0.5` |
| Opening gap | first bar of the session: \|open − previous session close\| ≥ `k_gap`·ATR14 | `k_gap = 1.0` |

The Alert payload contains condition, measured values, threshold and bar, and the `price_alert` source translator turns it into the opening prompt. Multiple conditions on the same bar and ticker produce **a single** composite Alert.

### Cooldown

After an Alert, the same ticker does not generate others for `alert_cooldown_hours` (default **3**, configurable), counted in calendar hours. It is read from the Event log (last accepted `IngestAlert` for the ticker), without in-memory state that would be lost on restart.

### Earnings Alerts

- Only for **positions in portfolio**. Alert to the PM `earnings_alert_days` trading days before earnings (default **3**), once per event.
- Daily `earnings_alerts` job in pre-market (`premarket_open`); date source: fundamental/calendar data already in cache.
- The macro calendar remains with the Market Analyst with existing fixed activations; the Risk Gate continues to block new entries within `earnings_embargo_days`.

### S9 acceptance

All tests use fake clock, calendar and bar provider:

- **job deadlines**: at every bar close, never outside session; changing `bar_timeframe` changes cadence and ATR;
- **invalid value**: rejected at startup;
- **trailing**: activates at `entry + k_trail_act·ATR`, moves stop only upward and emits `trade.stop_moved`;
- **Alert conditions**: each trips at the threshold boundary and not below; multiple conditions ⇒ a single Alert;
- **cooldown**: respected even after a Runtime restart;
- **earnings**: Alerts only for positions, 3 trading days before, once only;
- **ticker under analysis**: the Alert becomes a cycle message;
- **grep**: no residual `interval="1d"` as operating bar default.
