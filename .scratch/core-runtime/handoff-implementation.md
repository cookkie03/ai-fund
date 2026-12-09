# Handoff — implementation of the unique Runtime (chat `/goal`)

## Goal (to paste into `/goal`)

> Implement the trading-agent unique Runtime following `.scratch/core-runtime/spec.md`, slices S1–S8 in order, test-first. Every slice leaves the suite green and has its own commit. You are done when the «Definition of done» (§13 of the spec) is verified, documentation and wiki are updated, code and wiki are pushed, and `.scratch/core-runtime/report.md` is written.

> §14 of the spec (S9: global timeframe, trailing and Alert) is a **subsequent** goal. Do not implement it here: if you need a hook, leave only the expected interfaces (job registry, `IngestAlert`).

## Context in three lines

Today every CLI command builds a full Office and writes to the DB, and the engine checks the DB every 0.5 s and Alpaca every 30 s. Luca decided (2026-11-20) a **Runtime**: single process, single DB writer, commands, reads and events via HTTP + SSE, thin clients, no polling. Design is closed: **do not reopen decisions**, implement them.

## Where

- Code repo: `trading-agent`, branch **`docs/agent-restart`** (not `main`, which is old). Base: commit with ADR 0003 and spec, subsequent to `6d228b3`. Path: `/Users/luca/Documents/Projects/trading-agent` on Mac, `/home/luca/trading-agent` on Minisforum. Before starting, run `git pull`.
- Wiki: `trading-agent-wiki`, branch `main`. On Mac the local copy `/Users/luca/Documents/Projects/trading-agent-wiki` has old uncommitted changes and is behind `origin`: **do not touch it**. Work on a clean worktree of `origin/main` (`git worktree add <dir> origin/main -b <branch>`, push with `git push origin HEAD:main`) or on the Minisforum copy.

## Read before writing code (in this order)

1. Repo `AGENTS.md`: wiki rules, skills and documentation.
2. `.scratch/core-runtime/spec.md`: **the binding source**, including interfaces, event catalog, slices and acceptance criteria.
3. `docs/adr/0003-single-writer-event-driven-runtime.md` and `GLOSSARY.md` (Runtime section): use these terms in code and messages.
4. Wiki: `wiki/_meta/hot-cache.md`, `wiki/system/foundation/architecture.md#Unique Runtime — 2026-11-20`, `wiki/system/interface/frontend-module.md`.
5. Code to touch: `workflows/office.py` (`run`, `run_once`), `storage/office_db.py` (`transaction`, migrations), `execution/order_flow.py` (`sync_broker_orders`, `approve`, `SystemHalt`), `execution/trade_manager.py`, `interface/cli.py`, `bootstrap.py`, `tests/interface/test_cli.py`, `compose.engine.yaml`.

## How to work

- **Skill**: read and apply `tdd` for every slice, `codebase-design` for `runtime/` interfaces, `code-review` over the whole branch before closing.
- **Slice order**: S1 → S2 → S3 → S4 → S5 → S6 → S7 → S8. S3 and S4 depend only on S1; S7 depends on S1 and S3.
- **Commit**: one per slice, message `feat(runtime): S<n> <title>`. Before each commit: `uv run pytest` and `uv run ruff check .` green.
- **graphify**: before reading sources run `graphify query "<question>"`; after code changes run `graphify update .`.
- **New dependencies**: `fastapi`, `uvicorn`, `httpx`, added with `uv add` and locked in `uv.lock`.
- **Tests**: no real sleeps. Clock and waiter injected, broker and stream fake (`tests/fakes/`). The real Alpaca test remains under the `integration` marker and is not mandatory.
- **Delegations** to `claude -p`: only model `my-combo`, never `free`.
- **Ignore** `openbb-ui/` and `telegram-claude/`: Telegram is out of scope and its future contract is `RuntimeClient`.
- **Do not commit**: `data/trading-agent.db*`, `nohup.out`, `.serena/`, `graphify-out/`, `frontend/tsconfig.tsbuildinfo`.

## When to stop and ask Luca

Only if you need a decision **not** covered by the spec and the work cannot proceed with a reversible default. Examples: changing a Risk Gate rule, an undescribed order semantics, behavior with real capital. For everything else choose the simplest solution consistent with the spec and annotate it in the report as "choice made".

## End of work

1. Run `code-review` on the branch diff from the spec base, then fix the problems found.
2. Verify §13 of the spec, including the smoke with `curl -N …/v1/events`, and report the output.
3. Update documentation: `docs/architecture.md`, `docs/office-engine.md`, `docs/dashboard.md` (rewritten as Runtime API), `README.md`. Update wiki: log at the end, board, hot-cache, `system/foundation/implementation-status.md`. Distinguish what is implemented from what is verified.
4. Write `.scratch/core-runtime/report.md` with:
   - slices done, with commit hashes;
   - tests run and results;
   - choices made without Luca;
   - deviations from the spec, with reason;
   - what remains and known risks.
5. Commit and push code (`docs/agent-restart`) and wiki (`main`).
6. Tell Luca you are done, with the link to the report: he will take it to the design chat for review.

## Pending point, not to do without ok

`docs/frontend.md:21` still says «Clearly distinguish paper and live trading». PRODUCT.md says not to show paper/live mode in the UI. The correction waits for Luca's ok and is not part of this goal.
