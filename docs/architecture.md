# Architecture

How the code is organized and why. Requirements and decisions live in the wiki (`wiki/system/foundation/codebase-architecture.md`, `decision-log.md`); decisions with lasting effect on the code are ADRs in [`docs/adr/`](adr/). This page is the source of truth for the module map and the dependency rules; the README links here instead of repeating them.

## One program

The whole product is one TypeScript program ([ADR 0012](adr/0012-one-language-typescript.md)): `server/` holds accounts, agents, jobs, HTTP and serves the built pages of `frontend/`. Node 26 runs the `.ts` files directly, with no build step, on the SQLite built into Node.

`server/src/engine.ts` starts everything in one process; `server/src/main.ts` is the command line. The supervisor (`runtime/supervisor.ts`) keeps one account runtime (`runtime/account-runtime.ts`) per account. Each one is the only writer of its account's database, under an exclusive lock, and runs its own scheduler (`runtime/scheduler.ts`). The process has one thread: database calls are synchronous, network calls are asynchronous.

The pages and the command line only talk HTTP and server-sent events to it. That passage, browser to program, is the only one left: the keys, the databases and the agents must not reach the browser.

Files: `<data_dir>/control.db` (user, sessions, accounts, encrypted secrets, LLM endpoints) and one database per account, `<data_dir>/accounts/<id>/office.db`. See [storage.md](storage.md).

## Folders of `server/src`

Imports go from top to bottom.

```text
engine.ts, main.ts   start the program; command line (client.ts calls a running one)
api                  HTTP: login, accounts, reads, commands, events, the built pages
runtime, bridge      account runtime, supervisor, scheduler, jobs, commands, read model; the Assistant
workflows            delivers tasks to agents and runs one analysis cycle
tools                what an agent can read and do, per role
execution            order drafts, Risk Gate, order flow, trades, broker reconciliation
data                 database-first cache, vendor routing and one adapter per vendor (data/vendors/)
storage              SQLite stores (office, control, auth, secrets), migrations, retention, backups
config               environment names, defaults, paths, office settings
leaf folders         agents (harness), analysis (pure calculations), brokers (Alpaca),
                     scheduling (task rules), prompts (system prompts and loader)
```

Small shared files at the root of `src`: `clock.ts`, `decimal.ts`, `mutex.ts`, `log.ts`.

The direction has a few exceptions today: `runtime` and `bridge` use each other (the runtime builds the Bridge, the Bridge reads through `runtime/reads` and runs commands), `config/settings-store.ts` reads and writes settings versions through `storage`, and `data` and `analysis` import some types from above them.

Rules:

- Vendor code stays in its adapter: `brokers/` for the broker, `data/vendors/` for data. Everything else uses the project's types.
- `storage` persists and never calls a vendor or a model. The database is the single source of truth ([code-standards.md](code-standards.md)).
- No agent tool sends an order to the broker. Orders reach it only through `execution/order-flow.ts`, after the Risk Gate.
- Environment variables are named and read in `config/env.ts`; built-in defaults are in `config/defaults.ts`. Settings chosen in the cockpit are versioned in the database ([ADR 0006](adr/0006-versioned-configuration.md)).
- Modules receive what they depend on; `runtime/account-runtime.ts` is where the parts of an account are chosen and joined. Tests and the synthetic office replace the broker, the model and the data there.

## Main flows

**Analysis cycle.** A scheduled task (`scheduling/tasks.ts`) is delivered by `workflows/office.ts`, which opens a cycle run by `workflows/cycle.ts`. Each agent runs on the harness with the tools of its role (`tools/`). The Portfolio Manager accepts or defers the order draft (`tools/drafting.ts`, `execution/order-draft.ts`); an accepted draft goes to the order flow (`workflows/cycle-decisions.ts`).

**Agent harness.** `agents/types.ts` is the contract; `agents/runtimes.ts` picks the runtime named in the agent's settings; `agents/harness.ts` runs Pi inside the process, with only the tools of the run ([ADR 0010](adr/0010-pi-agent-harness.md), ADR 0012). Every run ends with an `agent.run_finished` event.

**Orders.** `execution/order-submission.ts` passes an accepted draft through the halt, the Risk Gate (`execution/risk-gate.ts`) and the approval setting, then sends it once per `client_order_id`. A Portfolio Manager sell of a whole position moves the take profit of the open bracket; a partial one sells that part at the market price (`execution/sell-submission.ts`). Neither asks the user unless the approval setting says so. The halt is in `execution/order-cancellation.ts`; broker updates from the stream and the periodic sync are applied by `execution/broker-sync.ts`; fills open and close trades in `execution/trade-manager.ts`.

**Trade reviews.** A closed trade queues a review task for its ticker agent (`workflows/trade-review.ts`).

**Commands.** `POST /v1/commands/{name}` (`api/commands.ts`) runs the command of `runtime/commands/table.ts` (and of the Bridge, `bridge/commands.ts`), checked with its `zod` schema. `runtime/commands/execute.ts` runs it once per key and records the outcome as an event. Committed events reach the event stream (`runtime/events.ts`, `api/events.ts`).

**Reads.** `GET /v1/read/{name}` is answered by the functions of `runtime/reads/`, listed in `api/reads.ts`; price bars and indicators are in `api/market.ts`.

**Market data.** `data/cache.ts` answers from the database while fresh and asks the vendors of `data/routes.ts` otherwise. See [data-acquisition.md](data-acquisition.md).

## Types shared with the pages

`server/src/api/contract.ts` takes the types of every read and command from the functions that answer them. The frontend imports from it with `import type` only, so nothing is written twice and no server code reaches the browser.

## Code conventions

- Modules are named after their domain, kebab-case. No `utils`, `helpers`, `common` or `misc` modules.
- Every module opens with a one-line `/** ... */` comment; every function has one.

## Files over 400 lines

Kept on purpose:

- `server/src/storage/migrations.ts`: append-only list of schema migrations; applied entries are never edited.
- `server/src/brokers/alpaca.ts`: the one adapter of the broker.
- Some test modules, grouped by the behavior they cover.
- Frontend: `lib/runtime/demo-data.ts` (demo data), `ds/ui/sidebar.tsx` (vendored shadcn/ui component), and pages under redesign (`app/settings/accounts.tsx`, `app/pages/settings.tsx`, `features/chart/chart-view.tsx`), not restructured without Luca's approval.

## Frontend

React and TypeScript (Vite). `src/app/` pages and shell, `src/features/<area>/` what belongs to one cockpit area, `src/ds/` the design system (shadcn/ui on Base UI), `src/lib/` the client of the program and shared formatting. See [frontend.md](frontend.md).
