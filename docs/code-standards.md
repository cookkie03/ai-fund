# Code standards

Status: proposal dated 2026-12-08, pending Luca's approval. Applies to the Python
backend (`agents/`, `brokers/`, `data/`, `execution/`, `runtime/`, `storage/`,
`tools/`, `workflows/`, `bootstrap.py`) and to the React/TypeScript cockpit
(`frontend/src`). It complements, and does not replace, the
[Python commenting conventions](../wiki/system/foundation/python-commenting-conventions.md),
the [design system](design-system/README.md) and the [architecture](architecture.md).

## Why this exists

The December audit found production bugs caused not by a wrong calculation but by
the **shape** of the code:

- an analysis cycle left `open` forever after a restart;
- Scheduled tasks dropped by a cursor kept in memory;
- duplicate orders;
- jobs that never start.

They all belong to the same family: **a state that can exist without an owner who
closes it, or two copies of the same state that can drift apart**. These rules
aim to make such states unrepresentable, not to rely on remembering to handle
them. Every rule is derived from code in this repository; examples cite
`file:line` at commit `67fef3d`.

Priority order when two rules pull in opposite directions:

1. **Correctness of money and orders** (broker, Risk Gate, order flow).
2. **Lifecycle and source of truth** (sections 1 and 2).
3. **Explicit errors** (section 3).
4. Readability, boundaries, names, style (sections 4-8).

---

## 0. English only

The repository is **100% English**. This covers code, identifiers, comments,
docstrings, log messages, error messages and exception texts, UI strings, agent
prompts (`prompts/`), tests (names, fixtures, assertion messages), documentation
(`README.md`, `AGENTS.md`, `GLOSSARY.md`, `docs/`), commit messages, PR titles and
descriptions, and stored enum values that end up in the database or the API.

The only exemption is the internal wiki under `wiki/`.

- Domain terms use their English names everywhere (DB, Python, API, UI): *analysis
  cycle*, *Scheduled task*, *Risk Gate*, *Portfolio Manager*. Where today's code or
  data carries an Italian value (for example the cycle outcome `"rimando"`), the
  rename is a code change with a data migration, done in its own PR; until then,
  docs quote the existing literal as code.
- Text in other languages that is still in the repository (outside `wiki/`) is
  debt: translate it when you touch the file, and never add new text in another
  language.
- Links into `wiki/` are fine; do not copy Italian wiki text into the repository.

---

## 1. Lifecycle invariants

### 1.1 Whoever opens it closes it, in one place

Every resource or open state (analysis cycle, `submitting` order, delivered
Scheduled task, thread, connection, lock, file) has **a single owner**: the
function that opens it is the one that guarantees it gets closed, with
`try/finally` or a context manager. Called functions *decide an outcome*; they do
not close.

**Today (wrong).** `Office.deliver` opens the cycle (`workflows/office.py:494`),
then hands control to `CycleRunner.run` (`workflows/office.py:544`), which closes
it in **12 different places** by calling `_close_cycle` before each `return`
(`workflows/cycle.py:622-830`). The `finally` in `deliver` only cleans up an
in-memory dictionary (`workflows/office.py:548`), not the cycle. Any unexpected
exception inside `run()` (for example `_process_order_flow` in the `ticker_state`
branch, `workflows/cycle.py:721`, which is not guarded) or a killed process leaves
the row at `cycles.status = 'open'`. On the next pass `get_active_cycle`
(`storage/office_db.py:1172`) finds that cycle and `deliver` appends the new tasks
as messages to a cycle nobody is running anymore: the ticker is stuck forever.

**How to write it.**

```python
class CycleOutcome(StrEnum):
    ACCEPTED = "accepted"
    DEFERRED = "deferred"
    POSTPONED = "postponed"       # today stored as "rimando"; rename with a migration
    INTERRUPTED = "interrupted"   # no decision: crash, stop, restart


# workflows/office.py: the only owner of the cycle
cycle_id = self.db.open_cycle(ticker=ticker, opened_ts=now_iso, ...)
outcome = CycleOutcome.INTERRUPTED
try:
    outcome = runner.run()            # decides and returns, never closes
finally:
    self.db.close_cycle(cycle_id, outcome=outcome)
```

`CycleRunner.run` becomes a function that returns a `CycleOutcome`; the side
effects shared by every close (pending proposals, the dossier `status` section,
the `cycle.closed` event, the next Scheduled task) live **once** inside
`close_cycle` or in a `finish_cycle(outcome)` function called only by the owner.
Twelve `return`s with the same `_ensure_future_scheduled_task(); _close_cycle(...)`
pair are the sign that closing has no owner.

### 1.2 Every non-terminal state is reconciled at startup

A restart is a clean crash. For every table with intermediate states
(`cycles.open`, `scheduled_tasks.pending`/being delivered,
`orders.submitting`/`submitted`, `proposals.processing`) there must be a
reconciliation function run by `Runtime.start` **before** the scheduler starts;
it is idempotent and tested.

**Today (right, use as the model).** `Runtime.start` takes the DB lock
(`runtime/core.py:340`) and then calls `reconcile_broker()`
(`runtime/core.py:285`), which realigns `submitted`/`submitting` orders with the
broker; the same reconciler is hooked to stream reconnection
(`runtime/core.py:210`).

**Today (missing).** Nothing equivalent exists for `cycles`: no code looks for
`open` cycles at startup. The same holds for `proposals.status = 'processing'`
(claim at `workflows/cycle.py:661`): if the process dies after the claim, the
proposal stays `processing` with nobody to bring it to an outcome.

**How to write it.**

```python
# runtime/core.py, in start(), after the lock and before the scheduler
def _reconcile_local_state(self) -> None:
    """Bring everything a previous process left open to a terminal state."""
    with self.office.db.transaction():
        for cycle in self.office.db.open_cycles():
            self.office.finish_cycle(cycle["id"], CycleOutcome.INTERRUPTED)
            # the ticker gets a new Scheduled task: the work restarts, it is not lost
        self.office.db.release_processing_proposals()
        self.office.db.release_claimed_tasks()
```

Practical rule: when you add a non-terminal state to a table, add in the same PR
(a) its reconciliation and (b) a test "process died in this state → restart →
terminal state".

### 1.3 State transitions are explicit and atomic

Persistent state is a state machine: values in a `StrEnum`, allowed transitions
written in one place, updates done with *compare-and-set*
(`UPDATE … SET status = :new WHERE id = :id AND status = :expected`) and a check
on `rowcount`.

**Today (right).** Claiming the accepted proposal (`workflows/cycle.py:661`) uses
exactly this pattern: if `rowcount != 1` another actor already took it and the
cycle does not proceed.

**Today (wrong).**

- `close_cycle` (`storage/office_db.py:1137`) updates without
  `AND status = 'open'`: two concurrent closes overwrite each other's outcome
  without noticing.
- `mark_scheduled_task` validates the status against a tuple of strings
  (`storage/office_db.py:1099`) and increments `attempts` on `delivered` too
  (`storage/office_db.py:1105`): the attempt counter does not count attempts.
- The lists of "open" order states are copied by hand and drift apart:
  `('submitted', 'open', 'queued')` in halt (`execution/order_flow.py:146`),
  `('submitted', 'open', 'queued', 'pending')` in `cancel_entry_if_unfilled`
  (`execution/order_flow.py:1211`), `('submitted', 'submitting')` in the sync
  (`execution/order_flow.py:803`). A `submitting` order is not cancelled by halt.

**How to write it.**

```python
class OrderStatus(StrEnum):
    PENDING = "pending"; QUEUED = "queued"; SUBMITTING = "submitting"
    SUBMITTED = "submitted"; OPEN = "open"; FILLED = "filled"
    CANCELLED = "cancelled"; EXPIRED = "expired"; REJECTED = "rejected"

LIVE_AT_BROKER = frozenset({OrderStatus.SUBMITTING, OrderStatus.SUBMITTED, OrderStatus.OPEN})
```

and queries use `LIVE_AT_BROKER`, not literals. A new state is added in one place
and the type checker finds whoever does not handle it (`match` with
`assert_never`).

### 1.4 Threads and stop: one owner, one deadline, an observable outcome

Every thread has an owner that starts and stops it. Stopping is cooperative (an
`Event` checked at waiting points, including the tool loop and LLM calls) and has
an outcome: if the thread does not finish by the deadline, the owner does **not**
carry on as if it had.

**Today (wrong).** `Supervisor._stop_account_runtime` does `join(timeout=5.0)`
(`runtime/supervisor.py:213`) and then calls `runtime.stop()` anyway, which
releases the DB lock; `restart` immediately builds a new Runtime on the same DB.
But the scheduler runs cycles **inside its own thread**
(`runtime/scheduler.py:102` → `Office.run_once` → `deliver` → `CycleRunner.run`),
and a cycle with LLM calls lasts far longer than 5 seconds: the old (daemon)
thread can keep writing while the new Runtime starts. This is a direct path to
the orphaned cycle of section 1.1 and to a violated "single writer".

**How to write it.** Stop propagates a signal that the cycle checks between steps
and closes with `CycleOutcome.INTERRUPTED`; the owner waits for the thread and,
if the deadline passes, leaves the account in `error` ("stop not completed")
instead of starting a second writer.

### 1.5 Locks: `with`, one per invariant, never across the network

- Always `with lock:`; never manual `acquire()`/`release()`.
- A lock protects **a declared invariant** in a comment next to its definition
  ("protects X and Y"), not "the class".
- Never hold a lock (or an SQLite transaction) during a network call.
  `Runtime.execute` says so and does it: network commands manage separate
  transactions (`runtime/core.py:418-426`). That is the model.
- All `OfficeDB` writes go through the same lock: today `open_cycle` and
  `close_cycle` take it, `mark_scheduled_task` (`storage/office_db.py:1092`) does
  not.

---

## 2. A single source of truth

### 2.1 State lives in the DB; memory is only a rebuildable cache

The account database is the system's source of truth; the broker is the source of
truth for orders and positions. In-memory state is allowed only if it is
**derived**, can be thrown away at any moment and rebuilt from the DB without
losing anything. If a restart changes behavior, that state was not a cache: it was
a second source of truth.

**Today (wrong): the `DueCursor`.** `due_scheduled_tasks`
(`storage/office_db.py:1078`) already knows which tasks are due:
`status = 'pending' AND when_ts <= now AND next_attempt_ts <= now`. On top of that
query, `Office` keeps an in-memory cursor (`workflows/office.py:120`) that filters
out every task with `when <= last_delivered_when`
(`workflows/scheduling.py:264`) and advances after delivery
(`workflows/office.py:735`). Consequences:

- with `max_parallel = 1` and two tasks with the same `when`, the first is
  delivered, the cursor moves to that `when` and the second, still `pending` in
  the DB, is dropped on every pass until the next restart;
- a failed task, requeued with backoff, has a `when` the cursor has already
  passed: it will never be retried;
- the scheduler only notices it as a symptom and patches it with a `wait(1.0)`
  (`runtime/scheduler.py:137`: "Overdue tasks exist but were not deliverable
  (e.g. filtered by cursor/limits)").

**How to write it.** No cursor. The DB says what is due; delivery is an atomic
claim, and the claim is released by reconciliation:

```python
def claim_scheduled_task(self, task_id: int, now_ts: str) -> bool:
    """True if this process took the task; False if it was already taken or no longer pending."""
    cur = self._connection.execute(
        "UPDATE scheduled_tasks SET status = 'delivering', claimed_ts = ? "
        "WHERE id = ? AND status = 'pending'",
        (now_ts, task_id),
    )
    return cur.rowcount == 1
```

**Today (wrong): dead state duplicating the DB.**
`Office._active_cycles_by_ticker` (`workflows/office.py:122`) is written (`:500`)
and cleared (`:548`) but **never read**: the truth is already
`cycles.status = 'open'`. Delete it. In-memory state nobody reads today is the
state someone will read tomorrow instead of the DB.

**Today (wrong): `CycleRunner._last_seen_message_id`**
(`workflows/cycle.py:88`) is a per-chat read pointer, in memory only. If the
cycle restarts it does not know what it has already read. If it must survive, it
belongs in a table; if not, recompute it from the DB on every pass.

### 2.2 The DB follows the broker, not intentions

Write to the DB what the broker has confirmed. A failed broker operation must not
produce a record saying it succeeded.

**Today (wrong).** Halt tries to cancel every open order, ignores the error
(`execution/order_flow.py:155-156`, `except Exception: pass`) and then marks the
order `cancelled` in the DB anyway. If Alpaca did not receive the cancellation,
the cockpit shows as "cancelled" an order that is still live at the broker. Same
pattern in `cancel_entry_if_unfilled` (`execution/order_flow.py:1241-1243`): the
failed `cancel` is ignored and the order becomes `expired`.

**How to write it.** If the cancellation fails the order keeps its state (or moves
to `cancel_requested`), the error goes to the inbox, and broker reconciliation
closes it once the broker confirms.

### 2.3 Idempotency: the key comes from the intent, not from chance

Every command with an external effect (order, cancellation, message) carries a
**deterministic** idempotency key, derived from what identifies the intent.
Repeating the same intent (retry, double click, restart halfway) must produce the
same key.

**Today (right).** HTTP commands require `Idempotency-Key`
(`runtime/http.py:477`) and `Runtime.execute` returns the saved result when the
key is already known (`runtime/core.py:412`). Order submission correctly tells
apart the three outcomes of a broker error: order found by `client_order_id`,
explicit rejection, unknown outcome that stays `submitting` for reconciliation
(`execution/order_flow.py:534-580`).

**Today (wrong).**

- The `client_order_id` has a random suffix:
  `f"ord-{ticker}-{side}-{draft_hash[:8]}-{uuid4().hex[:6]}"`
  (`execution/order_flow.py:334`). The idempotency check right below (`:337`)
  finds an existing order only if the caller already passes a `client_order_id`;
  the same intent repeated generates a new id and therefore a new order. This is
  the structural root of duplicate orders.
- The cockpit client generates a new key on every call by default
  (`frontend/src/lib/runtime/client.ts:106`,
  `idempotencyKey = crypto.randomUUID()`): a double click on "Approve" is two
  different commands.

**How to write it.**

```python
# The same cycle with the same draft always produces the same id.
cid = client_order_id or f"ord-{cycle_id}-{draft.draft_hash[:16]}"
```

In the frontend the key is created when the intent is born (dialog opened,
`useMutation` mounted) and reused on every retry of that intent.

### 2.4 Record a fact when it is true

An event or timestamp saying "X happened" is written after X, or with an outcome.

**Today (wrong).** `DataRefreshJob.run` and `NewsIngestionJob.run` record
`job.ran` **before** running (`runtime/jobs.py:199`, `:230`): a job that fails is
recorded as run and the next attempt slips by a whole interval. Conversely
`_get_last_run` returns `None` if the read fails (`runtime/jobs.py:100-102`), and
`None` means "never run, start now": a read error becomes a job that restarts on
every step.

**How to write it.** `job.started` and `job.finished{ok, error}` as two events;
`next_run` is based on the last `finished`; a read error propagates and the
scheduler records it as a job failure, not as "never run".

---

## 3. Errors

### 3.1 Three kinds of failure, three treatments

| Kind | Example | Treatment |
|---|---|---|
| **Domain outcome** | Risk Gate blocks, broker rejects the order, no data for the ticker | Typed return value (`Outcome`, `CommandResult(ok=False)`, `Read{state:"missing"}`). Not an exception. |
| **Transient failure** | broker timeout, OpenBB provider down, LLM 5xx | Typed exception (`BrokerUnavailable`, `ProviderUnavailable`) caught **in one place**, by the owner of the retry, with persisted backoff. |
| **Bug** | `KeyError`, `TypeError`, violated invariant | Let it propagate to the thread/request boundary, which calls `logger.exception` and marks the resource as failed (section 1). |

`Outcome` in `execution/order_flow.py:189` and `CommandResult` are the model for
the first kind.

### 3.2 `except Exception: pass` and its disguises are forbidden

Today the backend has **53** `except Exception:` followed by `pass`, plus dozens
of `except Exception: return []/None/{}/True`. A caught exception must end in one
of these ways: re-raised as a domain type, turned into an explicit domain outcome,
or logged with `logger.exception` **and** reflected in observable state (inbox,
resource status, metric). "Log and continue" is allowed only in the loop that
isolates one item from another (section 3.4).

Allowed, when documented with a comment explaining why and with the narrowest
possible type:

```python
except AlpacaAPIError as exc:  # leg already cancelled by its OCO sibling: 404 expected
    if exc.status_code != 404:
        raise
```

Today the same case is written `except Exception: pass` with the comment
(`bootstrap.py:401`): the comment is there, but the block also swallows a timeout.

### 3.3 "No data" is not "read failed"

The commenting conventions already ask for this; here it becomes a signature rule.
`None` / an empty list means **"the data does not exist"**. A failed read is an
exception.

**Today (wrong), in order of severity.**

- `AlpacaBracketAdapter.find_by_client_id` returns `None` on any error
  (`bootstrap.py:429-433`). It is exactly the function the order flow uses to
  decide whether an order already exists after a submit error
  (`execution/order_flow.py:541`) and that the sync uses for `submitting` orders:
  a timeout is read as "the order is not there".
- `is_market_open` returns `True` if the broker does not answer
  (`bootstrap.py:456-461`). In trading you fail **closed**: unknown data does not
  authorize an action.
- `get_order` → `None` on error (`bootstrap.py:436-441`); in
  `cancel_entry_if_unfilled` `None` becomes "status `open`, filled 0"
  (`execution/order_flow.py:1226-1235`) and leads to a cancel.
- The data reads of `CacheMarketDataAdapter` return `[]`/`{}` on error
  (`bootstrap.py:248-308`): the agent receives "no news" instead of "source
  unavailable" and reasons over a false void.
- A failing `json.loads` of the ticker state becomes `{}`
  (`workflows/cycle.py:708-710`): corrupt state is read as "no decision".

**How to write it.**

```python
def find_by_client_id(self, client_order_id: str) -> BrokerOrder | None:
    """The order with this client id, or None if the broker does not know it.

    Raises BrokerUnavailable if the broker does not answer: that is not "not found".
    """
    try:
        return self._client.get_order_by_client_id(client_order_id)
    except APIError as exc:
        if exc.status_code == 404:
            return None
        raise BrokerUnavailable(str(exc)) from exc
    except requests.RequestException as exc:
        raise BrokerUnavailable(str(exc)) from exc
```

### 3.4 Errors in loops: isolate the item, do not hide the loop

A loop that processes N independent items (orders to sync, tasks to deliver, jobs)
catches per item, records that item's outcome and continues. The loop itself
catches nothing.

**Today (right).** `sync_broker_orders` catches per order and continues
(`execution/order_flow.py:806-815`).

**Today (wrong).** In `Scheduler.step` jobs run in sequence without isolation
(`runtime/scheduler.py:105-107`): if one job's `next_run` or `run` raises, the
following jobs in the list do not run in that step, and the exception bubbles up
to `run()`, which waits 1 s and starts over (`runtime/scheduler.py:152`).

### 3.5 The linter enforces it

Proposed configuration (to apply in a code PR, not here): add to
`[tool.ruff.lint].select` in `pyproject.toml` the rules `BLE` (blind except),
`S110` (`try/except/pass`), `S112` (`try/except/continue`) and `TRY`
(`raise ... from`). Justified exceptions are marked `# noqa: BLE001 — <why>`, as
`runtime/supervisor.py:110` already does.

---

## 4. Module boundaries

### 4.1 Dependency direction

```
interface/ ─▶ runtime/ ─▶ workflows/ ─▶ execution/ ─▶ brokers/ (Protocol)
                 │            │              │
                 └────────────┴──────────────┴──▶ storage/ (sole DB access)
bootstrap.py: composition only (creates and wires), no logic
```

- **SQL only in `storage/`.** Today there are about 100 `connection.execute`
  calls outside `storage/` (32 in `workflows/`, 23 in `execution/`, 25 in
  `runtime/`, 20 in `tools/`). Example: `CycleRunner._close_cycle` updates
  `proposals` with direct SQL (`workflows/cycle.py:91-102`), so the rule "a closed
  cycle leaves no pending proposals" lives not in `OfficeDB` but in whoever
  remembers to run it. State rules live next to the data: an
  `OfficeDB.close_cycle` method that closes cycle and proposals in the same
  transaction.
- **`bootstrap.py` composes, it does not implement.** Today it contains the real
  adapters for Alpaca (`AlpacaBracketAdapter`, `bootstrap.py:311`), market data
  (`CacheMarketDataAdapter`, `:219`) and the LLM fallback (`FallbackBackend`,
  `:77`). The adapter that sends real orders is therefore outside `brokers/`, the
  only package under `mypy --strict` (`pyproject.toml`, `files = ["brokers"]`).
  Adapters belong in `brokers/`, `data/`, `agents/`.

### 4.2 Explicit dependencies, not `getattr` / `hasattr`

A required collaborator is a required constructor parameter, typed with a
`Protocol`. An optional collaborator is `X | None` and its `None` has a documented
meaning.

**Today (wrong).** `getattr(self.runtime.office, "data_cache", None)`
(`runtime/jobs.py:156`, `:170`) and `hasattr(self.office, "order_flow")`
(`runtime/core.py:243-247`, `:287`): if the wiring changes name or a piece is
missing, the job simply does nothing, with no error. This is how a "job that never
starts" happens with no log.

### 4.3 `Any` only at the edge with the outside world

`Any` is allowed where untyped data enters (LLM JSON, HTTP response) and must
disappear in the function that validates it. Today it appears in internal
signatures: `Office.deliver(self, scheduled_task: Any)`
(`workflows/office.py:450`), `event_log: Any` (`workflows/cycle.py:74`),
`db: Any` in `ensure_next_check_task` (`workflows/scheduling.py:299`).

---

## 5. Functions, names, types

### 5.1 Small functions, one level of abstraction

A function does one thing at the level of abstraction of its name; if it needs
numbered comments "# 1. … # 2. … # 5." to be followed, each of those steps is a
function. Rough limits: ~40 lines, a single level of `try`, at most one early
guard `return` plus the final one.

**Today (wrong).**

- `CycleRunner.run` (`workflows/cycle.py:622`) is a `while True` of more than 200
  lines with 12 exits, inline SQL and order logic; `Office.run_once`
  (`workflows/office.py:644-737`) repeats the same deliver-success-failure block
  twice, once for the parallel branch (`:689-711`) and once for the sequential one
  (`:714-731`).
- `Supervisor.start`/`restart` duplicate word for word the Runtime construction
  and thread start (`runtime/supervisor.py:97-115` and `:168-186`).

**How to write it** (`run_once`):

```python
def run_once(self, now: datetime | None = None) -> list[str]:
    if self.halt.is_halted():
        return []
    now_dt = now or self.get_now()
    batch = self._claim_due_batch(now_dt)          # query + merge + atomic claim
    return [self._deliver_and_record(t, now_dt) for t in batch]   # a single path


def _deliver_and_record(self, task: ScheduledTask, now: datetime) -> str:
    try:
        result = self.deliver(task)
    except Exception:
        logger.exception("Delivery failed for task %s", task.task_id)
        self.db.reschedule_failed_task(task.task_id, record_task_failure(task, now))
        return "failed"
    self.db.mark_scheduled_task(int(task.task_id), status="delivered")
    return str(result)
```

Parallelism, if needed, is `executor.map(self._deliver_and_record, batch)`: same
path, no copy.

### 5.2 Types that make the wrong state impossible

- **States and outcomes** are `StrEnum` or `Literal`, never `str` with a comment.
  Today: `self.status: str = "stopped"  # needs_setup | running | error | stopped`
  (`runtime/supervisor.py:41`); cycle outcomes as free strings (`"accepted"`,
  `"deferred"`, `"rimando"`) in `workflows/cycle.py`.
- **Money and quantities** are `Decimal` from input to output; `float` only inside
  the adapter, at the edge with an SDK that requires it (as `bootstrap.py:421`
  does for Alpaca).
- **Times** are UTC-aware `datetime`. Conversion to an ISO string happens in a
  single helper (`storage/office_db.py:26`, `utc_now_iso`), not with
  `.isoformat().replace("+00:00", "Z")` repeated (`workflows/office.py:652`,
  `:705`, `:725`).
- **Data crossing a boundary** (DB row → domain, LLM JSON → domain) becomes a
  frozen dataclass in **one** conversion function. Today `_to_scheduled_task`
  (`workflows/office.py:37`) accepts `ScheduledTask | dict | Any` and an unknown
  `source` silently becomes `TaskSource.AGENT` (`:44-45`): a corrupt value must be
  an error, not a default.
- **Time is injected.** `Office.get_now`, the `Scheduler` `clock` and the
  injectable `Waiter` (`runtime/scheduler.py:20-62`) are the model: no
  `datetime.now()` in domain logic.

### 5.3 Names

- Domain concepts are named as in the [glossary](../GLOSSARY.md), in English:
  *analysis cycle*, *Scheduled task*, *Risk Gate*. One concept, one name, across
  the whole stack (DB, Python, API, UI).
- Do not mix meanings in one enum: today cycle outcomes include both `"rimando"`
  and `"deferred"` without the code saying how they differ; a `CycleOutcome` with
  a docstring per value makes it explicit (and section 0 asks for the Italian
  value to be renamed).
- Booleans read as questions (`is_halted`, `has_ticker_agent`); functions are verbs
  that state the effect (`claim_…`, `close_…`, `reconcile_…`); no `_lazy_init_…`
  for functions that do heavy I/O and can fail.

### 5.4 Dead code

Every public function has a production caller or is removed. A test that exercises
it does not count as a caller.

**Today (wrong).** `OrderFlow.cancel_entry_if_unfilled`
(`execution/order_flow.py:1202`) says "Cancel unfilled entry order when next
scheduled task runs on ticker", has a test
(`tests/execution/test_order_flow.py:417`) and **no caller**: unfilled entry orders
stay open at the broker. The green test gives false confidence. Such a function is
either wired (in `deliver`, when the new cycle opens on the ticker) with a test
that goes through `deliver`, or deleted.

---

## 6. Logging and events

- **Event log** (`runtime/events.py`) for domain facts the cockpit or a replay must
  see (`cycle.opened`, `order.status_changed`). Written in the same transaction as
  the state change, as the `on_commit` hook already does.
- **`logging`** for operations: `logger.exception` inside an `except` for
  unexpected errors (it carries the stack), `logger.warning` for expected
  degradation, `logger.info` for start/stop.
- Format with arguments, not f-strings:
  `logger.error("Delivery failed for %s", tid)`. Today `workflows/office.py:702`,
  `:722` use f-strings and `logger.error` without a stack.
- An error that changes what the user sees **also** goes to the inbox or the
  resource status: nobody reads the log alone.
- Never secrets in logs or events (the supervisor already complies:
  `status_detail` without secrets).
- Log and error messages are in English (section 0); today many are in Italian
  (for example `runtime/supervisor.py`, `bootstrap.py`).

---

## 7. Tests

- **Lifecycle tests** for every resource in section 1: "exception halfway →
  terminal state", "process died in state X → restart → reconciled". Use
  `FakeBackend` (`agents/fake_backend.py`) raising at step N.
- **Tests on data edge cases, not only the happy path**: two Scheduled tasks with
  the same `when` and `max_parallel = 1`; a failed and retried task; the same
  command sent twice with the same key; a broker timing out on
  `find_by_client_id`. Each audit bug is one of these cases.
- **Tests from the real entry point**: a rule like "an unfilled entry is cancelled
  at the next task" is tested through `Office.deliver`, not by calling the method
  directly (section 5.4).
- Tests are offline and deterministic: injected clock and waiter, no real
  `sleep`.
- Frontend: today there are no tests at all (no `*.test.*` in `frontend/src`).
  First target: the normalizers in `features/*/api.ts` and the state selection
  (loading/error/empty/data) of shared components.

---

## 8. Frontend

The visual rules are in [DESIGN.md](../DESIGN.md) and
[docs/design-system](design-system/README.md): pages import from `@/ds` and only
lay out. These are the logic rules.

### 8.1 Server state: TanStack Query only, one source

- Runtime data lives in the TanStack Query cache, read through hooks in
  `features/*/hooks.ts`. It is not copied into `useState`; local state is UI only
  (panel open, selected tab), like `app/ui-state.tsx`.
- **The frontend does not rebuild domain data.** Today several `fetch*` functions
  have a `source: "derived"` branch that redoes in the browser what the Runtime
  should expose: the portfolio summary rebuilt from `portfolio`, `equity_history`
  and `trades` (`frontend/src/features/portfolio/api.ts:217`), agent status rebuilt
  from the latest cycles (`frontend/src/features/office/api.ts:145-160`). It is a
  second source of truth with its own rules, which drifts from the first as soon
  as the backend changes. Domain data is computed once, in the backend, and exposed
  through an endpoint.
- Payload parsing happens in **one** normalization function per endpoint
  (`normalizeAgent`, `normalizeTool` in `features/office/api.ts` are the right
  place); components receive clean types, not `unknown` or `Row`.

### 8.2 Four explicit states, never confused

Every view that reads data distinguishes **loading**, **error**, **empty** and
**data**. An error is never shown as "empty" or as "feature not available".

**Today (wrong).**

- `HealthSection` (`frontend/src/app/pages/settings.tsx:371`), `PromptSection`
  (`:199`), extractors (`:331`): if the query fails they show the title
  *"… is not exposed yet"* with the text *"The Runtime did not answer."*. A Runtime
  that is down is presented as a missing feature.
- `recentCycleMessages` silently drops cycles whose read fails
  (`frontend/src/features/office/api.ts:141`, `.catch(() => null)`): the "derived"
  view shows fewer cycles without saying so.
- `pages/agents.tsx` handles neither `isPending` nor `isError`.

**Today (right).** `exposed()` (`frontend/src/features/office/api.ts:129-136`)
catches **only** the "endpoint not exposed" error and rethrows everything else:
that is the correct way to narrow a `catch`.

**How to write it.** A shared component in `ds/blocks` that takes the query and
renders the four states, so no page reinvents them:

```tsx
<QueryView query={q} empty={<Empty…>No positions yet</Empty>}>
  {(data) => <PositionsTable rows={data} />}
</QueryView>
```

The error state says what failed and offers "Retry" (`q.refetch`).

### 8.3 No "not exposed yet" in the product

A section that does not work end to end is not shipped. Today the interface shows
many: `home.tsx:94`, `:97`, `:101` ("Reserve not exposed yet", "A limit for it is
not exposed yet"); `settings.tsx:77`, `:139`, `:199`, `:331`, `:371`;
`agents/assign-task.tsx:50` ("Run now and Repeat need the Runtime (not exposed
yet)"); `decisions.tsx:139`; `portfolio/api.ts:551` (sector limit always `ok`
because sectors "are not exposed by the Runtime yet": a risk check showing green
without data).

Rule: either the backend exposes the data and the UI shows it, or the UI does not
show the section. Work in progress stays on a branch, or behind a development flag
that is off in production. A risk indicator without data is shown as "unknown",
never as `ok`.

### 8.4 Commands from the cockpit

- One idempotency key per intent (section 2.3), not per call.
- Button disabled while `isPending`; an `ok: false` outcome (domain refusal,
  documented in `lib/runtime/client.ts:105`) is shown with its `reasons`, distinct
  from a network error.
- After a command, invalidate the affected query or wait for the SSE event; no
  optimistic updates on orders and money.

### 8.5 Components

- A page file lays out sections; a section with its own logic (query, state, more
  than ~80 lines) goes into its own file in `app/<area>/`. Today `settings.tsx`
  (411 lines) and `portfolio.tsx` (397) hold many sections.
- Props typed with a named `type`, not one-line inline objects (see
  `ds/blocks/reason-dialog.tsx:8`).
- No status strings duplicated across components: labels live next to the type
  (like `STATUS_LABEL` in `lib/orders.ts:32`).

---

## 9. Checklist for every PR

Before opening the PR, answer yes to every relevant item:

- [ ] Every state/resource I open has a single owner and is closed in `finally`.
- [ ] Every new non-terminal state has its startup reconciliation and a crash test.
- [ ] No in-memory state duplicating the DB or the broker.
- [ ] State transitions are `UPDATE … WHERE status = expected` with a `rowcount` check.
- [ ] External effects carry a deterministic idempotency key.
- [ ] No `except Exception` returning an "empty" value or `True`, no `pass`.
- [ ] "No data" and "read failed" are distinct in the signature.
- [ ] States and outcomes are enums; money in `Decimal`; times in UTC.
- [ ] SQL only in `storage/`; no `getattr`/`hasattr` for wiring.
- [ ] Every new public function has a production caller.
- [ ] UI: loading, error, empty and data are distinct; no "not exposed yet" section.
- [ ] Everything I added is in English (code, comments, logs, UI, prompts, docs, commit message).

---

## 10. Most serious violations today (commit `67fef3d`)

Ordered by risk. Fixes are owned by another session working on `execution/`,
`runtime/`, `workflows/`, `data/refresh.py`; this list is a reference, not a plan.

| # | Where | Problem | Rule | Effect |
|---|---|---|---|---|
| 1 | `workflows/office.py:494`, `:544-548`; `workflows/cycle.py:622-830`; `storage/office_db.py:1172` | The cycle opens in `deliver` and closes in 12 `return`s of `CycleRunner.run`; no `finally`, no reconciliation of `open` cycles at startup | 1.1, 1.2 | Cycle `open` forever after crash/restart; the ticker's next tasks land in a cycle nobody runs |
| 2 | `runtime/supervisor.py:213`; `runtime/scheduler.py:102` | Restart with `join(timeout=5)` then a new Runtime, while the old thread may still be inside an LLM cycle | 1.4 | Two writers on the same DB; interrupted cycle left open |
| 3 | `execution/order_flow.py:333-334` | `client_order_id` with `uuid4()`: the same intent repeated gets a different id | 2.3 | Duplicate orders |
| 4 | `bootstrap.py:429-433` | `find_by_client_id` → `None` on any error, used by the order flow (`execution/order_flow.py:541`) and the sync | 3.3 | A timeout is read as "order does not exist" during reconciliation |
| 5 | `workflows/scheduling.py:245`, `:264`; `workflows/office.py:120`, `:679`, `:735` | In-memory `DueCursor` on top of the DB `pending` query | 2.1 | Tasks with the same `when`, or retried after a failure, are never delivered until restart |
| 6 | `execution/order_flow.py:146-163` | Halt: failed `cancel` ignored (`pass`), order marked `cancelled`; `submitting` not included | 2.2, 1.3 | DB says "cancelled", the broker has the order live |
| 7 | `execution/order_flow.py:1202-1260` | `cancel_entry_if_unfilled` never called; inside, `get_order` → `None` treated as `open` and a failed `cancel` ignored | 5.4, 3.3, 2.2 | Unfilled entries stay open at the broker; if wired as is, it would mark uncancelled orders `expired` |
| 8 | `bootstrap.py:456-461` | `is_market_open` → `True` if the broker does not answer | 3.3 | Fails open: decisions made as if the market were open without knowing |
| 9 | `runtime/scheduler.py:102-107` | Cycles run inside the scheduler thread; jobs run in sequence without isolation | 1.4, 3.4 | Jobs do not start while a cycle runs, or when an earlier job raises |
| 10 | `runtime/jobs.py:199`, `:230`, `:83-102` | `job.ran` recorded before running; a failed read of the last run = "never run" | 2.4 | Failed jobs recorded as run; jobs restarting on every step |
| 11 | `proposals.status = 'processing'` (`workflows/cycle.py:661`) | Correct claim, but no reconciliation if the process dies afterwards | 1.2 | Accepted proposal stuck in `processing` |
| 12 | `bootstrap.py:248-308` | Data reads: `except Exception` → `[]`/`{}` | 3.3 | Agents reason on "no data" when the source is down |
| 13 | `workflows/office.py:122`, `:500`, `:548` | `_active_cycles_by_ticker` written and never read | 2.1 | Dead state duplicating `cycles.status` |
| 14 | `storage/office_db.py:1092-1111`, `:1137` | `mark_scheduled_task` without the lock and with `attempts` incremented on `delivered`; `close_cycle` without `AND status='open'` | 1.3, 1.5 | False counters; concurrent closes overwriting each other |
| 15 | `runtime/jobs.py:156`, `:170`; `runtime/core.py:243-247`, `:287` | Wiring via `getattr`/`hasattr` | 4.2 | Missing pieces silently disabling a job |
| 16 | `frontend/src/lib/runtime/client.ts:106` | New `Idempotency-Key` on every call by default | 2.3 | Double click = double command |
| 17 | `frontend/src/app/pages/settings.tsx:199`, `:331`, `:371` | Query error shown as "not exposed yet" | 8.2 | Runtime down presented as a missing feature |
| 18 | `frontend/src/features/portfolio/api.ts:551` | Sector limit shown `ok` without data | 8.3 | False green risk check |
| 19 | `frontend/src/features/portfolio/api.ts:217`; `features/office/api.ts:145-160` | Domain data rebuilt in the browser (`source: "derived"`) | 8.1 | Second source of truth in the UI |
| 20 | Backend, 53 occurrences | `except Exception: pass`; `pyproject.toml` does not enable `BLE`/`S110` | 3.2, 3.5 | Invisible errors |
| 21 | `GLOSSARY.md`, `AGENTS.md`, `docs/*.md`, Python comments/docstrings/logs, `prompts/`, stored value `"rimando"` | Italian text and values outside `wiki/` | 0 | The repository is not English-only |

---

## Maintaining this document

- When a violation in the list is fixed, remove it from the table in the same PR;
  when a "today (wrong)" example changes, update the reference or replace it with
  the new code as a "right" example.
- A new rule enters here only with an example taken from the repository.
- Once Luca approves the standard, the decision is recorded in the
  [decision log](../wiki/system/foundation/decision-log.md).
