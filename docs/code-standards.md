# Code standards

For the server (`server/`, TypeScript) and the cockpit (`frontend/src`). The folder layout is in [architecture.md](architecture.md), the visual rules in the [design system](design-system/README.md).

The worst bugs of this project did not come from a wrong calculation but from the shape of the code: a state that nobody closes, or two copies of the same state that drift apart. These rules try to make such states impossible.

When two rules pull in opposite directions: first correct money and orders, then lifecycle and source of truth, then explicit errors, then readability.

## 0. English only

Code, comments, logs, errors, UI texts, prompts, tests, documentation, commit messages and stored values are in English. Only `wiki/` is in Italian. Domain words are those of the [glossary](../GLOSSARY.md): one concept, one name.

## 1. Every open state has one owner

- A cycle, an order being sent, a task, a lock, a stream: the function that opens it closes it, with `try` / `finally`. The functions it calls decide an outcome; they do not close.
- Every unfinished state is settled at startup, before the scheduler runs, because a restart is a crash. `runtime/account-runtime.ts` does it: open cycles, interrupted proposals, missing trade reviews, the broker. A new unfinished state needs its startup step and a test "died in this state, restarted".
- A state changes with compare-and-set, and the code checks who won:

  ```ts
  db.run("UPDATE orders SET status = ? WHERE id = ? AND status = ?", to, orderId, from).changes === 1
  ```

- Statuses are unions of strings (`type Side = "buy" | "sell"`), not free `string`.
- Stopping must be able to fail visibly. An account whose old runtime did not stop stays in `error`; a second writer is never started.

## 2. The database is the single source of truth

- The account database is the truth; for orders and positions the broker is. What is kept in memory must be rebuildable from them: if a restart changes behaviour, it was a second source of truth.
- **Change the broker first, then record.** Never write that something happened because you asked for it. A failed cancellation leaves the order as it was, says so in the inbox and is tried again.
- An order the broker may have received but did not confirm stays `submitting`, for the broker sync to settle.
- Repeating a request must not repeat its effect: orders carry a `client_order_id` and are looked up at the broker before being sent; commands run once per key.
- Record a fact when it is true: "finished" is written after the work, with its result.

## 3. Transactions and async

The program has one thread. Database calls are synchronous, network calls are `async`.

- `db.transaction(() => ...)` saves all of it or nothing. **Never `await` inside it**: `Database` throws if the function returns a promise.
- After every `await` the world may have changed: read again before writing what depends on it.
- A sequence that must not be interleaved across network calls uses `Mutex` (`mutex.ts`). It is not re-entrant: only the exported function takes it; inner ones say "the caller holds the lock" in their comment. `execution/order-flow.ts` is the model.
- Every `fetch` has a timeout (`AbortSignal.timeout`); cancelling is an `AbortSignal`.

## 4. Errors: fail closed, never silently

| Kind | Example | Treatment |
|---|---|---|
| Domain outcome | Risk Gate blocks, broker says no, command refused | a returned value with its reasons, not an exception |
| Temporary failure | broker timeout, vendor down, model error | a typed error (`BrokerUnavailable`), caught by whoever retries |
| Bug | wrong type, broken invariant | let it reach the loop or request boundary, which logs it and marks the work failed |

- **"No data" is never "the read failed".** `null` or `[]` means there is nothing. A failed read throws. `brokers/types.ts` states this for every broker call.
- A trading path that cannot read something does not act: an unreadable order is not "not filled", unreadable settings are not "automatic approval".
- No empty `catch`. A broad `catch` logs (`logger` of `log.ts`, `errorText`) **and** shows the problem in a state: a returned refusal, an inbox item, a status. A test finds the empty ones; whether a problem is shown well is for the review.
- In a loop over independent items (orders, tickers, jobs) catch per item, record it and continue.
- Never write secrets in logs, events or errors.

## 5. Validate at the edges

Everything from outside is checked once, with `zod`, where it enters: HTTP bodies, command inputs, tool arguments, vendor answers, settings. Inside, use clean types; `unknown` does not travel further.

- Database rows, stored JSON, tool arguments and API JSON are `snake_case`. TypeScript names are `camelCase`, types `PascalCase`.
- Prices, quantities and risk are `Decimal` (`decimal.ts`, `dec` throws on anything unreadable).
- Times are stored as UTC text (`toIso`, `parseIso` of `clock.ts`; a time without a zone is refused). Vendor times become UTC only in `data/vendor-times.ts`; the New York day and session are in `scheduling/tasks.ts`. Write no other conversion (issue #178).
- Time is injected (`Clock`), so tests choose it.

## 6. Writing TypeScript here

- Node 26 runs the files directly: `.ts` in imports, `import type` for types, no `enum`, `namespace` or parameter properties.
- Plain functions, early returns, clear names. The first argument is what the function works on. A class only when there is state to keep.
- No clever types, no generics for one use, no layer with one user.
- A one-line `/** ... */` comment on each module and on every function, private and nested ones too. Inside a function, comment the why. `server/test/code-standards.test.ts` fails on a function without one.
- Files under about 400 lines; the exceptions are listed in [architecture.md](architecture.md#files-over-400-lines).
- Every exported function has a caller in the product; a test is not a caller. Unused code is deleted.
- Dependencies are passed in, not looked up.

## 7. Tests

- `node:test` and `node:assert/strict`, no mocking library. Cases that differ only in data go in a table.
- Offline and repeatable: injected clock, fake broker (`server/test/brokers/`), scripted agents, no real sleep, no network.
- One test for each new piece of logic. A defect fix starts from a failing test.
- Test the hard cases: failure halfway, a restart, the same command twice, a broker that times out.
- Never weaken an assertion to make a test pass.

```bash
cd server && npm run typecheck && npm test
```

## 8. Frontend

- Pages only lay out; visual pieces come from `@/ds`.
- Data of the program is read with `useRead(name, query)` and changed with `useCommand(name)` (`lib/runtime/hooks.ts`). Its types come from the program; do not declare them again.
- Do not copy server data into `useState`, and do not compute in the browser what the program should answer.
- A view that reads data shows four different states: loading, error, empty, data. An error is never shown as empty.
- A refused command (`CommandRefused`) shows its reasons. No optimistic update on orders or money.
- A risk indicator without data is "unknown", never "ok". A section that does not work is not shipped.

## 9. Checklist for every PR

- [ ] Everything I open has one owner and is closed, also after a failure or a restart.
- [ ] A new unfinished state has its startup step and a crash test.
- [ ] Nothing in memory duplicates the database or the broker.
- [ ] State changes are `UPDATE ... WHERE status = expected` and I check `changes`.
- [ ] No `await` inside a transaction; I read again after an `await`.
- [ ] The broker is changed first, then recorded; repeating a request does not repeat its effect.
- [ ] No silent `catch`; "no data" and "read failed" are different.
- [ ] External input is checked with `zod`; money in `Decimal`; times in UTC.
- [ ] Every function has its comment; no file grew past 400 lines without a reason.
- [ ] One test per new logic, offline; `npm run typecheck` and `npm test` pass.
- [ ] The UI tells loading, error, empty and data apart.
- [ ] Everything I added is in English.
