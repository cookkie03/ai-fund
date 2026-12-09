# Review S1–S8 of the Runtime and handoff for the correction goal

Date: 2026-11-20. Review base: `5639a72` (branch `docs/agent-restart`). References: `spec.md`, `report.md`, ADR 0003.

## Goal (to paste into `/goal`)

> Fix the R1–R12 problems listed in `.scratch/core-runtime/review.md`, test-first. Every problem must have a test that fails before the fix and passes after. You are done when suite and ruff are green, the smoke of the §«Final verification» passes, `report.md` contains a §«Review corrections» with hashes and choices made, and code and wiki are pushed without ahead/behind.

Operational rules: identical to `handoff-implementation.md` (AGENTS.md, skill `tdd`, one commit per problem or coherent group, `my-combo` for delegations, files not to commit). S9 remains out.

## What is verified

- `uv run pytest`: 304 passed, 2 skipped; `uv run ruff check .`: clean. Re-run in this review after rebuilding the local venv, which was corrupted (`uv sync --reinstall`).
- **Smoke with test Office** (fake broker and LLM, temporary DB, port 8799):
  - CLI `watchlist add/list`, `say`, `halt`, `resume` and `cycles list` work via HTTP;
  - the PM task is delivered immediately (`task.delivered`, `cycle.opened`, `cycle.closed`), without polling;
  - the SSE stream receives `command.accepted`, `message.appended`, `task.enqueued` and other events;
  - a second Runtime on the same DB is rejected.
- Not verified: Runtime with real Alpaca paper, real `trade_updates` stream, Docker container.

## Problems found

### Blockers: real order lifecycle does not work

**R1 — Broker stream never starts.** `runtime/core.py:100-101` reads `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`, but the project (`.env`, `bootstrap.py:337`, `brokers/alpaca.py:68`) uses `ALPACA_API_KEY` and `ALPACA_SECRET_KEY`. The stream remains `None`, and from there:
- no fill becomes a Trade;
- no order status is updated;
- **no reconciliation ever happens**, because the every-30-s sync loop was removed and reconciliation only starts from `stream.start()`.

Fix:
- read the same variables as the rest of the project, from a single config function;
- reconcile at Runtime startup even without stream;
- if credentials exist but the stream does not start, `health()` must say so.

**R2 — Broker effects inside the DB transaction.** `Runtime.execute` wraps every handler in `BEGIN IMMEDIATE`. Handlers making network calls (`ApproveOrder` → bracket submit, `Halt` → cancel orders, `ReconcileBroker`, `RefreshData`) have two problems:
- they hold the write lock for the whole network duration, blocking scheduler and cycles;
- if something fails after submit, rollback deletes the local trace of an order **already live at the broker**, which no reconciliation will ever see.

Fix: the transaction covers only local writes, and the network call is outside. For orders the scheme is: local `approved` write + event in tx → submit → second tx with outcome. On error a reconcilable local state remains (`submitting`, with `client_order_id`). `RefreshData` becomes truly asynchronous: responds 202 and the result arrives with the `data.refreshed` event, as per spec §5.

**R3 — Fragile stream.** `execution/alpaca_stream.py` has three defects:
- if `TradingStream.run()` ends, the thread exits without retrying and the stream remains dead;
- alpaca-py internal reconnections do not call reconciliation, so lost events are not recovered;
- `broker_stream_connected` becomes `True` as soon as the thread starts, not when the connection is actually established.

Also `paper` is read from a `settings.broker` that does not exist, so it is always `True`. This contradicts the decision "paper or live only from credentials": with live credentials the stream would connect to the paper endpoint.

Fix:
- reconnection loop with backoff and reconciliation at every (re)connection;
- real connection state (`broker_stream.connected` / `disconnected`);
- `paper` derived from `ALPACA_TRADING_URL`, as in `brokers/alpaca.py`.

**R4 — Reconciliation does not create Trades.** `sync_broker_orders()` only updates the status of local `submitted` orders and does not emit events. A fill that happened while the Runtime was off (entry, or TP/SL of a leg) leaves the order `filled` without a Trade, or an open Trade that at the broker is already closed.

Fix: reconciliation follows the same path as `apply_broker_update`, building synthetic updates from broker state, or compares broker positions with open Trades. It must emit events and remain idempotent.

### Important

**R5 — Jobs are periodic timers, not deadlines.** `runtime/jobs.py` uses fixed intervals:
- `expire_pending` every 15 min, `release_queued` every 5 min, `market_analyst_fixed` every 30 min;
- `last_run` lives only in memory, so if the Runtime restarts more often than once a week **retention never runs**, while data refresh restarts at every startup.

Fix, as per spec §7:
- `expire_pending` at the first real deadline of a pending order;
- `release_queued` at the next market opening (broker calendar);
- `market_analyst_fixed` at the next fixed activation;
- last run persisted (table `job_runs` or `job.ran` events in the Event log).

**R6 — Duplicate events.** `halt.changed` (verified via SSE), `order.approved` and `order.rejected` are emitted both from the handler and from the domain (`SystemHalt`, `OrderFlow`). Fix: emit only from the domain, not the handler. Test: one command produces exactly one domain event.

**R7 — Risk Gate not re-run at approval.** `handle_approve_order` calls `order_flow.approve(order_id)` without `ctx`, so the Risk Gate does not run with the current portfolio: an old pending can violate today's limits (positions, cash, sector). It was so in the old CLI too, but spec §5 requires it. Fix: build a fresh `RiskGateContext` in the handler.

**R8 — SSE. Three defects:**
- replay (`since`) happens before `subscribe`, so events committed in between are lost;
- a slow client loses events silently, while spec requires closing the connection so the client replays;
- every SSE client occupies a threadpool thread (`to_thread(sub.get, 15)`).

Fix: first `subscribe`, then replay, then deduplicate by `id`; close connection on full queue; async bridge (`loop.call_soon_threadsafe` + `asyncio.Queue`) as per spec §9.

**R9 — Possible scheduler busy-loop (to confirm with a test).** If there is a `pending` expired task that `run_once` does not deliver (e.g. filtered by `DueCursor`), `next_due_ts()` remains in the past and `waiter.wait(0)` spins empty. Fix: calculate the next deadline only on deliverable tasks, or apply a minimum backoff for undeliverable expired tasks, with a test demonstrating it.

### Minor

**R10 — Lock and startup.**
- The second Runtime builds the Office and migrates the DB **before** taking the lock, then exits with a traceback. The lock must be taken first, with a clean message and exit code ≠ 0.
- Startup still prints `poll interval: 0.5s`, leftover from the old loop: remove it.

**R11 — Client and transport.**
- `Say` records the actor (`cli`, `ui`) as author instead of `user`: agents see the message as written by «cli». The author must remain `user`, with the actor in the event.
- `halt`, `resume` and `orders approve` from the CLI send `confirm=true` without asking anything: interactive confirmation or `--yes` needed.
- Synchronous SQLite reads run inside `async` handlers: move to `def` or `to_thread`.
- Token comparison must use `hmac.compare_digest`.

**R12 — Report and structure.** In `report.md`:
- commit hashes do not match the log (S1 is `7ec2ce3`, not `30a7d51`; S8 is `5639a72`);
- missing «choices made» and «deviations» paragraphs required by the handoff.

The stream is in `execution/alpaca_stream.py` instead of `runtime/broker_stream.py`, without the `BrokerUpdateStream` protocol foreseen by the spec: move it, or document the deviation.

## Final verification of the correction goal

1. Suite and ruff green.
2. Smoke with test Office (script like `scratchpad/smoke/run_smoke.py`: `build_test_office` + `Runtime` + `main(["run", "--port", …], runtime_factory=…)`):
   - a single `halt.changed` per command;
   - second Runtime rejected before touching the DB;
   - SSE with `?after=` without gaps during concurrent commands.
3. Test with fake broker and stream:
   - fill while Runtime off, then startup ⇒ Trade opened or closed correctly;
   - submit succeeds followed by error ⇒ reconcilable order, not lost;
   - stream drops ⇒ reconnection and reconciliation.
4. Optional, only if paper keys work: real startup with `ALPACA_*` and `health()` with `broker_stream_connected=true`. No orders.

## After the corrections (outside this goal)

- **S9**: global timeframe, trailing and Alert (spec §14). Before real orders, retuning of `k` coefficients.
- **Telegram**: the bridge becomes a `RuntimeClient` client.
- **Frontend**: restarts using reads and `/v1/events` as data source.
- **Real smoke**: LLM and Alpaca paper on Minisforum, with updated `engine` container.

---

# Second round — verification of corrections R1–R12 (2026-11-20, base `f44fa20`)

## Goal (to paste into `/goal`)

> Fix N1, N3 and the residual N2 of `.scratch/core-runtime/review.md` (§«Second round»), test-first. Do also N4–N6 if they remain simple. Every test must use the **real production forms**: `SafeBrokerReader`, which returns dictionaries with `qty`, and the wiring of `bootstrap.build_office`/`_lazy_init_alpaca_broker` where possible, not mocks with invented attributes. You are done when suite and ruff are green, the N1 reproduction below no longer closes the Trade, `report.md` has a §«Second round» with hashes and choices made, and code and wiki are pushed without ahead/behind.

## Verified

- 336 tests passed, 2 skipped; ruff clean.
- Smoke with test Office: a single `halt.changed` per command (R6 ok); second Runtime rejected with exit 1 and clean message (R10 ok); `say` produces immediate delivery and full cycle; no «poll interval» log.
- Checked in code and resolved: R1 (centralized `ALPACA_*` credentials, reconciliation at startup), R3 (reconnection with backoff, `paper` derived from URL), R5 (real deadlines, `job.ran` persisted), R6, R7, R8, R10, R11, R12.

## New problems

### N1 — Blocker: reconciliation closes all open Trades

`OrderFlow.sync_broker_orders()`, part 2, reads position quantity with `p.get("quantity", 0)`. In production however the reader is `SafeBrokerReader` (`bootstrap.py:_lazy_init_alpaca_broker`), which returns dictionaries with the key **`qty`**. Every position therefore results as 0, and **at every reconciliation** (startup, stream reconnection, `ReconcileBroker` command) every open Trade is closed in the DB even if the position is still open at the broker. Tests passed because they used mocks with `quantity`.

Reproduction, run in this review: `build_test_office(broker_reader=SafeBrokerReader(reader with AAPL qty=10))` + `record_entry_fill`, then `sync_broker_orders()`. Result: Trade closed, `exit_price=150.0` (= entry), `exit_reason='tp'`.

The bug also corrupts data: the closure happens **invented**, at entry price and with reason «tp». The Trade log is the performance record (decision Q68).

Fix:
- normalize positions with a single model (`qty`), in a single point;
- close a Trade only if the broker truly confirms the position no longer exists;
- use the real exit fill (closed TP/SL leg order, or account FILL activity). If not reconstructible, reason `reconciled_unknown` + Inbox entry, never «tp» with entry price;
- if position reading fails, do not touch Trades.

### N2 — High: a network error on send can leave an order orphan at the broker

> **Status (verified 2026-11-20 on `89c2a7c`)**: fixed in `9f0655d` for the ambiguous case (timeout ⇒ `submitting`, found via `client_order_id`). **Still to do**: a definitive broker rejection (4xx) remains `submitting` forever, because the `BracketBroker` contract does not distinguish definitive errors from ambiguous ones. A typed exception (`BrokerRejected` vs `BrokerUnavailable`) in the Alpaca adapter is needed, or a deadline: `submitting` older than N minutes and not found at the broker ⇒ `rejected` + Inbox.

In `_submit_order_locked`, any `submit_bracket` exception sets state to `rejected`. With a timeout the order may already have been accepted by Alpaca: locally it appears rejected, and reconciliation looks only for `submitted`/`submitting` with `broker_order_id IS NOT NULL`, so it will never see it. The `submitting` state introduced by R2 is overwritten and serves no purpose.

Fix:
- on exception, call `broker.find_by_client_id(client_order_id)`: if the order exists → `submitted` with its id; if the broker is unreachable → remains `submitting` without `broker_order_id`;
- reconciliation must also look for `submitting` by `client_order_id`;
- `rejected` only for an explicit broker rejection (4xx error).

### N3 — Medium: command audit is no longer atomic with the effect

After R2, the handler runs in autocommit and `command.accepted` is written in a subsequent transaction. If the process crashes between the two, the effect remains without audit, and a retry with the same `Idempotency-Key` re-executes the command: e.g. `Say` duplicates the message. Spec §5 required a single transaction.

Fix: local-only handlers (`EnqueueTask`, `Say`, watchlist, `MarkInboxRead`, `IngestAlert`, `Reject`) return to a single transaction with the audit. The split remains only for commands with network calls, and the deviation is documented in the report.

### Minor

- **N4**: the scheduler does not wake up on `order.created` and `order.status_changed`, so deadlines for `expire_pending`/`release_queued` calculated on a new order can slip until the next wake-up (≤ 1 h, thanks to `data_refresh`). Fix: add them to the wake list.
- **N5**: R9's backoff is a 1-s polling while an undeliverable expired task remains. Fix: exclude that task from the deadline calculation, or mark it, instead of repeating the check every second.
- **N6**: `interface/cli.py` takes the lock on the DB path read from config, not on the DB actually opened by the Runtime. Two different sources, coincident in production but not with `runtime_factory`. Fix: a single function that resolves the DB path, used by both the lock and `build_office`.

## Lesson for future goals

Tests with hand-built mocks hid N1. For everything that reads broker data, at least one test must go through the production wiring (`SafeBrokerReader` and real adapters with fake client).

---

# Review closure (2026-11-20, base `e21532d`)

Verified: 350 tests passed, 2 skipped, ruff clean. The N1 reproduction leaves the Trade open when the position is still present at the broker. The reconciliation block accepts `qty` and `quantity`, does not touch Trades if positions are not readable, and reconstructs the exit from the broker or records it as `reconciled_unknown`. N2, N3, N4 and N6 applied; N5 postponed and accepted (1-s backoff only with a stuck task).

**The offline Runtime review is closed.** The next and final gate before real orders is a test with Alpaca paper and real LLM on Minisforum, not another review round. After the test come S9 (spec §14) and the frontend.
