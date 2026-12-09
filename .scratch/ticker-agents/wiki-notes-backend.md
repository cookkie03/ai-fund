# Wiki Backend Notes (Ticker Agents and Ticker Card)

Date: 2026-11-22
Branch: `ticker-agents-backend`
Internal documentation for updating the project wiki by the main session.

## 1. Added domain concepts
- **Ticker agent (`ticker_agent`)**: role with persistent identity `ticker:<SYM>`, supervisor `portfolio_manager`. Coordinates specialists in the ticker chat, formulates the thesis and submits the operational proposal (`submit_proposal`). No order creation permissions.
- **Ticker Card (Dossier)**: structured state persisted on `dossier_versions` table in append-only version format (`ticker`, `version`, `ts`, `author`, `sections_json`, `document_json`).
  - Each fact has `author`, `ts`, `reference_date`, `confidence` and `status` (`active` | `stale` | `superseded`).
  - Automatic `stale` marking applied at read on specialist sections (`dossier_stale_days`, default 30 days).
  - History accessible via `/v1/read/dossier_history` and single immutable versions via `/v1/read/dossier?ticker=&version=`.
- **Proposals (`proposals`)**: persistent table of proposals sent to PM (`ticker`, `agent`, `status`, `direction`, `conviction`, `sizing_fraction`, `risk_reward`, `submitted_ts`, `decided_ts`, `decided_by`, `reason`, `cycle_id`).
  - Proposal states: `pending`, `accepted`, `deferred`, `rejected`, `asked`, `processing`.
  - Only `accept` (from PM or user command with confirmation) instantiates the deterministic Draft calculation and Risk Gate passage.

## 2. Coordination points with `portafoglio-backend`
- Migration for `dossier_versions` and `proposals` tables registered as **migration 8** (`008_ticker_dossier_versions`), preserving **migration 7** (`007_portfolio_backend`) of `portafoglio-backend`.
- In `runtime/queries.py` and `storage/office_db.py`, modifications to `portfolio()` read positions from the latest snapshot in a non-invasive way.
- When merging `portafoglio-backend` and `ticker-agents-backend`, verify ordered migration sequence 7 and 8.

## 3. Wiki pages to update
- `system/orchestration/parallelism-design.md`: register definitive adoption of Single Ticker Agent and versioned DB Card.
- `system/investment/state-schemas.md`: align dossier fields with binding JSON contract.
- `system/agents/agents.md`: add ticker agent role (`ticker:<SYM>`) with shared configuration `[agents.ticker_agent]`.
- `system/foundation/decision-log.md`: add corresponding decision entry to ADR 0004.
