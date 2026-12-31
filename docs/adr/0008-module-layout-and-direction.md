# ADR 0008: Flat domain packages, one-way dependencies and mixins for large aggregates

Note: the Python packages and mixins are superseded by [ADR 0012](0012-one-language-typescript.md).

Status: accepted by Luca on 2026-12-12 (repository cleanup, issue #61).

## Context

The engine had grown into a few very large files (`storage/office_db.py` 2,548 lines, `runtime/queries.py`, `tools/environment.py`, `runtime/http.py`, `execution/order_flow.py`, `runtime/jobs.py`, each over 1,000) and three package cycles (`tools` ↔ `runtime`, `workflows` ↔ `runtime`, `bootstrap` ↔ `data`). Environment variable names and built-in defaults were scattered across modules.

## Decision

1. **Flat top-level packages named after the domain**: `agents`, `analysis`, `brokers`, `config`, `data`, `execution`, `interface`, `prompts`, `runtime`, `scheduling`, `storage`, `tools`, `workflows`, plus `bootstrap.py` as the composition root. No `utils`, `helpers`, `common` or `misc` modules; no `src/` layout.
2. **Dependencies go one way**: `interface → runtime → bootstrap → workflows → tools → execution → data → storage → config`, with `agents`, `analysis`, `brokers`, `scheduling` and `prompts` as leaves. Scheduled-task rules moved from `workflows` to the new `scheduling` package so `runtime` and `tools` can use them without importing `workflows`; the Bridge tool catalog moved to `runtime`, the watchlist mutations to `tools`.
3. **Large aggregates are split into mixins that keep the public class**: `OfficeDB`, `ReadModel`, `ControlStore`, `DataCache`, `OrderFlow`, `TradeManager`, `CycleRunner`, `Office`, `OpenBBProvider`, `BridgeRunner`, `AgentEnvironment`. Callers and tests keep using the same class and methods; each mixin module holds one concern. Large closure functions are split into `register_<area>_routes` and `add_<group>_tools` modules.
4. **Configuration in `config/`**: environment variable names and the one reader in `config/env.py`, built-in defaults in `config/defaults.py`, file locations in `config/paths.py`.
5. **Files stay under about 400 lines**; exceptions are listed with their reason in [docs/architecture.md](../architecture.md#files-over-400-lines).

## Consequences

- Package cycles: three before, zero after. The import-graph check is a manual script for now; no new dependency was added for it.
- Mixins share state through `self` (the connection, the lock, the clock). A mixin is not a separately testable unit; tests target the composed class, as before.
- Splitting the remaining long methods (cycle loop, Bridge turn, command execution) is deferred: it changes control flow and needs characterization tests first.
