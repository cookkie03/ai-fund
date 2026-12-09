# Brief: Settings page

Luca's decisions of 2026-11-24, which complete the one of 2026-11-20 (wiki `system/interface/frontend-module.md`: «Settings: agents, models, prompts, schedule, budget, providers, broker account, DB and retention, Runtime health»). Page branch: **`configurazioni-frontend`** (backend and frontend together, PR to `main` with green CI).

## Decisions

1. **Editable and versioned settings**, like the Portfolio risk limits: edit with reason, validation against limits, history and restore of a version. The Runtime applies live what it can; the rest is marked «applies from the next restart» and the page says so before confirmation.
2. **Editable agent prompts**, with versions, diff against the previous one, reason and restore; the new prompt applies from the next cycle.
3. **API keys editable from the page** (OmniRoute, Alpaca, data providers): write-only. The Runtime stores them server-side outside the repository and the DB, never sends them back to the frontend (only «set / not set», last 4 digits, date, outcome of the last connection test), and records in the audit who and when, never the value.
4. **Placement by consistency** (choice left to me by Luca): every piece of information lives where it is used, Settings does not duplicate.
   - In **Settings**: Agents (model, endpoint, effort, budget, prompt), Providers and keys (OmniRoute, broker, data providers and their tests), Market and hours (hours, timeframe, cycle cadence, `max_parallel`, Scheduled task limits, order approval mode), Data and storage (retention, DB size, alert threshold, backup), Runtime health (jobs and last run, errors, versions, SSE connections).
   - **Elsewhere**, with a link from the Settings index: risk limits → Portfolio («Risk and constraints»); news sources → News; watchlist → Terminal; agent costs and tokens → Office; Halt → top bar.

## Rules that do not change

Single-writer Runtime, commands with `Idempotency-Key` and `X-Actor`, events in the same transaction; anything that touches capital or security (approval mode, broker keys) requires `confirm:true`; the Risk Gate remains sovereign; no paper/live distinction in the UI.

## Out of scope for now

Multiple users and permissions, deploy, editing the code or the agents' tools, adding new agents from the UI.
