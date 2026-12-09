# 0004. Ticker agents and ticker card

- **Status**: Accepted
- **Date**: 2026-11-22
- **Author**: Backend team

## Context

Previously the Portfolio Manager opened a cycle directly for each ticker, coordinating specialists in the ticker's chat. This structure weighed on the PM role and lacked a persistent, structured document to consult before decisions.

## Decision

1. **Ticker agents**: the `ticker:<SYMBOL>` role (`ticker_agent`) is introduced, which coordinates specialists, updates the card and submits a proposal to the PM (`submit_proposal`) without being able to place orders.
2. **Portfolio Manager at portfolio level**: compares open proposals (`read_proposals`), evaluates cash, positions and concentration, then decides with `decide_proposal` (`accept`, `defer`, `reject`, `ask`).
3. **Ticker card (Dossier)**: `ticker_state` evolves into a structured, versioned card (`dossier_versions`), with author, reference date, confidence and deterministic `stale` marking. `add_dossier_note` commands allow the user to add signed, idempotent senior opinions.
4. **Risk Gate unchanged**: `accept` always starts the deterministic Risk Gate verification before forwarding to the broker.

## Consequences

- Clear separation between ticker proposal and overall portfolio allocation.
- Version history consultable (`dossier_history`), with full compatibility for existing clients.
- Dedicated events for card and proposals (`dossier.updated`, `proposal.submitted`, `proposal.decided`).
