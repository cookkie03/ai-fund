# Porting guide (temporary: deleted when the last Python file is gone)

We rewrite the Python backend as TypeScript in `server/`. Same behaviour, much less code. Python stays at the
repository root as the reference until the end: read it, never edit it.

## Layout

`server/src/<package>/<module>.ts` mirrors the Python packages; `foo_bar.py` becomes `foo-bar.ts`. Merge small
modules that have one reader. Mixins disappear: a module exports plain functions whose first argument is what they
work on (`db: Database`, `flow: OrderFlow`). Tests: `server/test/<package>/<module>.test.ts`.
Import direction is the one in `docs/architecture.md`.

## What the repository is for (Luca, 2026-12-30)

It initialises and starts the server with working defaults. Everything a user may change (keys, models, runtime of each agent,
system prompts, vendors, limits, alerts, times) is a setting in the database, visible and editable in the cockpit. No settings
file. Environment variables only for what must exist before the cockpit opens: host, port, folders, API token. A constant that a
user could reasonably want to change becomes a setting, with its label and description in `config/settings-store.ts`.

## Rules

- Node 26 runs the `.ts` files directly: import with the `.ts` extension, `import type` for types, no enums, no
  namespaces, no parameter properties. Unions of strings instead of enums: `type Side = "buy" | "sell"`.
- Foundation to reuse, never to duplicate: `src/storage/database.ts` (`Database`: `all/get/run/exec/transaction/
  afterCommit`, `lockDatabase`), `src/decimal.ts` (`Decimal`, `dec`), `src/clock.ts` (`Clock`, `systemClock`, `toIso`,
  `parseIso`), `src/mutex.ts`, `src/log.ts` (`logger`, `errorText`).
- Names: functions and variables camelCase, types PascalCase. **Database rows, stored JSON, tool arguments and API
  JSON keep their snake_case keys**: the cockpit and existing databases depend on them. Do not map rows to camelCase.
- SQL, table names, stored values, event types and payloads, user-visible texts and prompts stay identical.
- The process has one thread. Drop every threading.Lock, Event, worker thread, serialized cursor and Protocol with one
  implementation. Database calls are synchronous; network calls are `async`. Never `await` inside `db.transaction`.
- After every `await` the world may have changed: re-read state before a write that depends on it, and use
  compare-and-set (`UPDATE ... WHERE id = ? AND status = ?`, then check `changes`).
- A lock that Python held across network calls becomes a `Mutex`. It is not re-entrant: only the exported entry point
  takes it, inner functions say "caller holds the lock" in their comment.
- Cancellation is an `AbortSignal`. Every `fetch` has a timeout (`AbortSignal.timeout`).
- Prices, quantities and risk use `Decimal` wherever Python does. Python `round()` is half to even.
- Python truthiness traps: `if x` is false for `""`, `[]`, `{}`, 0. JavaScript `[]` and `{}` are true. `x or y` is often
  `??` but not when 0 or "" must fall through. `None` in JSON is `null`; use `null` for stored or API values.
- Dates: Python `date`/`weekday()` start on Monday = 0, JavaScript `getUTCDay()` on Sunday = 0. Use UTC getters. New York
  time through `Intl.DateTimeFormat` with `America/New_York`.
- Time zones get their own engine after the port (issue #178). Keep today's times, wrong ones included, and mark a known
  defect with `// Issue #178`. Write no new conversion: reuse `src/scheduling/tasks.ts` (New York day and session) and
  `src/data/vendor-times.ts` (vendor times), and report what they do not cover.
- Validate external input (HTTP bodies, tool arguments, vendor answers, settings) with `zod`. No other new dependency.
- Errors: trading paths fail closed. "No data" (`null`, `[]`) is never used for "the read failed" (throw). No empty
  `catch`; a broad catch must log and be visible in the state. See `docs/code-standards.md`.
- Delete instead of porting: legacy `TRADING_AGENT_*` names, code with no caller (check with grep, tests do not count),
  compatibility layers inside the code, re-exports, comments about the Python past, "Q (Luca)/A" notes. **Keep**
  everything needed to open an existing data folder: migrations, encryption, password hashes, stored settings.
- Style: small functions, early returns, plain names, one-line `/** */` on each module and on **every named function**, exported or
  not, nested ones and named arrow functions too, saying in plain words what it does; inside a function a comment only for a "why". Luca reads this code while learning: no clever types, no generics for a single use, no class when a
  function will do. English only.
- Files under about 400 lines.

## Tests

`node:test` and `node:assert/strict`, no mocking library. Port the tests that protect behaviour; merge cases that differ
only in data into a table; drop tests of Python mechanics (threads, imports, mixins). On money, orders, Risk Gate, halt,
stops, auth, encryption and migrations port **every** behaviour. Never weaken an assertion to make it pass: when Python
and TypeScript disagree, Python is right; if you think Python has a bug, keep its behaviour and report it.

## When you finish

`cd server && npx tsc` has no error in your files, and `node --test 'test/<package>/**/*.test.ts'` passes. Do not commit, do not
touch files outside your assignment, do not install packages, do not start other agents. Work only inside this worktree.
Report in at most 25 lines: exported signatures other packages will call, what you deleted and why, every difference from
Python, possible Python bugs, anything not done. Do not claim a check you did not run.
