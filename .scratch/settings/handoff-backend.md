# Handoff: versioned configuration, prompts, keys and Runtime health (backend)

Repo `/home/luca/trading-agent`, branch **`configurazioni-frontend`** (the page branch, already created from `main` and pushed). Reply in English, concise, action before explanation. At the end of the work: green tests, clean ruff, `graphify update .`, commit and push to `configurazioni-frontend`. Do not open the PR and do not merge to `main`: the main session does that after the frontend.

**When to start and where:** the Bridge (`assistente-frontend`) and News (`notizie-frontend`) backends touch the same Runtime files (`runtime/commands.py`, `runtime/queries.py`, `runtime/core.py`, `storage/office_db.py`, `config/office.toml`, development scenario). **Start when at least the Bridge is merged to `main`**, and first bring `configurazioni-frontend` up to date with `main` (`git merge origin/main`). Work in your own worktree on `configurazioni-frontend` if the main checkout is busy. Do not touch `frontend/`: another session does that in parallel, with the contract below.

## Goal

Read `.scratch/settings/brief.md` first. Make the office configuration readable and editable from the cockpit through the Runtime: versioned settings with validation and restore, versioned agent prompts, write-only API keys, Runtime health.

## To read

- Wiki (`/home/luca/trading-agent-wiki/wiki/`): `system/interface/frontend-module.md`, `system/foundation/decision-log.md`, pages on configuration, budget and retention (`grep -ril "office.toml\|retention\|budget" wiki/system`).
- Repo: `AGENTS.md`, `docs/adr/0003-single-writer-event-driven-runtime.md`, `docs/dashboard.md`, `docs/storage.md`, `config/office.toml`, `config/office_settings.py`, `config/settings.py`, `prompts/loader.py`, `prompts/*.md`, `execution/risk_limits.py` (`RiskLimitsStore`, `BOUNDS`, `active_gate_limits`: **the model to follow**), `runtime/scheduler.py`, `runtime/jobs.py`, `runtime/http.py`, `runtime/queries.py` (`health`), `storage/retention.py`, `bootstrap.py`.

**Step 0:** survey how `office.toml`, the prompts and the keys are read today (who loads them, when, whether live) and start again from `RiskLimitsStore` instead of inventing a second mechanism. Report what you found.

## What to build

1. **Versioned settings** (`SettingsStore`, same shape as `RiskLimitsStore`): `office.toml` remains the default; changes from the cockpit are versions in the DB that override it. For each key: type, limits (`BOUNDS`), description in English, section, `apply: "live"|"restart"`. Sections and keys: `agents.<id>.{model, endpoint, effort, daily_budget_usd}`, `schedule.*`, `market.bar_timeframe`, `max_parallel`, `scheduled_task_min_days`, `scheduled_task_max_days`, `budgets.*`, `approval_mode` (capital: `confirm:true`), `retention.*`, `db_size_alert_mb`. **Excluded** (they live elsewhere): risk limits (existing `update_risk_limits`), news sources (`notizie-frontend`). The engine reads go through the store, so `live` changes take effect without a restart (engine, scheduler, budget); the `restart` ones are saved and flagged as pending. Changing `bar_timeframe` must be validated with the wiki note on the `k` coefficients (warning in the preview).
2. **Versioned prompts** (`PromptStore`): `prompts/*.md` remains the default; versions in the DB with author, reason, date; `prompts/loader.py` reads the active version at the **next cycle** (never mid-cycle). Diff computed server-side. Restore = a new version equal to an old one.
3. **Write-only API keys.** Managed keys: `OMNIROUTE_API_KEY`, `ALPACA_API_KEY` + `ALPACA_SECRET_KEY` (pair, like the validation in `config/settings.py`), and the data providers' keys if they exist (OpenBB). Storage **outside the repository and outside the DB**: a dedicated file with `0600` permissions (e.g. `~/.config/trading-agent/secrets.env`, configurable path), atomic write; documented precedence over `.env` and environment variables. The value never appears in responses, events, logs, `commands`/`events` (redact the payload before saving it), exceptions or the agents' tools. After saving, a read-only connection test (OmniRoute: model list; Alpaca: account) and hot reload of the clients if possible, otherwise `restart`. The broker keys require `confirm:true`. The HTTP server stays on `127.0.0.1`.
4. **Runtime health**: version and commit, start and uptime, scheduler jobs with last run/outcome/next, latest errors (from logs or from the events table), DB and WAL size, last backup, open SSE connections, broker and LLM provider status.
5. **DB backup**: `backup_db` command (online SQLite backup in `data/backups/`, configurable rotation); list of backups for reading. Restore remains manual and documented (not from the UI).
6. **Commands** (`Idempotency-Key`, `X-Actor`, envelope `{ok, data, reasons}`), all with `dry_run` for the preview:
   - `update_settings {changes: {<key>: value}, reason, confirm: bool, dry_run: bool}` → preview `{changes: [{key, old, new, apply, ok, reason|null}], warnings: [str]}`; `confirm:true` required if it touches `approval_mode`.
   - `restore_settings {version, reason}`.
   - `update_prompt {agent, text, reason, dry_run}` (preview with diff), `restore_prompt {agent, version, reason}`.
   - `set_secret {name, value, reason, confirm: bool}` → `data: {name, set: true, last4, test: {ok, detail}}`; `clear_secret {name, reason, confirm: true}`; `test_connection {target: "omniroute"|"alpaca"|"openbb"}`.
   - `backup_db {}`.
7. **SSE events** (on commit): `settings.updated {version, keys}`, `prompt.updated {agent, version}`, `secret.updated {name, set}` (never the value), `health.changed`.

## Contract (binding: the frontend uses exactly these names)

If you change it, update this file and `docs/dashboard.md` in the same commit and write it in the report. ISO UTC timestamps.

- `GET /v1/read/settings` → `{version, updated_ts, updated_by, pending_restart: [key], sections: [{id, title, items: [{key, label, description, type: "int"|"float"|"string"|"enum"|"time"|"bool", value, default, min|null, max|null, options: [str]|null, unit|null, apply: "live"|"restart", capital: bool, overridden: bool}]}]}`
- `GET /v1/read/settings_history?limit=` → `[{version, ts, actor, reason, changes: [{key, old, new}]}]`
- `GET /v1/read/agent_configs` → `[{agent, role, model, endpoint, effort, daily_budget_usd, today_cost, prompt_version, prompt_updated_ts}]` (`core` agents and the single `ticker_agent` configuration).
- `GET /v1/read/prompt?agent=` → `{agent, version, text, updated_ts, updated_by, reason, is_default}`
- `GET /v1/read/prompt_history?agent=&limit=` → `[{version, ts, actor, reason, chars}]`
- `GET /v1/read/secrets` → `[{name, label, set: bool, last4|null, updated_ts|null, updated_by|null, source: "store"|"env"|"none", test: {ok, detail, ts}|null}]`
- `GET /v1/read/runtime_health` → `{version, commit, started_ts, uptime_s, db: {path_label, size_bytes, wal_bytes, alert_mb, last_backup_ts|null}, jobs: [{name, last_run_ts|null, last_status: "ok"|"error"|null, last_error|null, next_run_ts|null}], errors: [{ts, source, message}], sse_clients, broker: {ok, detail}, llm: {ok, detail}}`
- `GET /v1/read/backups` → `[{name, ts, size_bytes}]`

## Development scenario

Extend `scripts/dev_cockpit_scenario.py` / `dev_cockpit_server.py`: settings history with 3 versions (one with a pending `restart` key), prompts with 2–3 versions for two agents, fake secrets in a temporary scenario file (one set, one not, one failed test), health with a failing job, two backups. No real key, no network. Never used in production.

## Verification

Test-first (skill `tdd`):
- validation against limits; `dry_run` does not write; history and restore; `approval_mode` without `confirm` rejected; `live` change read by the engine at the next cycle, `restart` flagged as pending;
- prompts: new version used from the next cycle and not by the current one; diff; restore;
- secrets: **the value does not appear** in the response, events, `commands` table, captured logs, exceptions, `GET /v1/read/secrets` (explicit test that searches for the string everywhere); file with `0600` permissions; incomplete Alpaca pair rejected; `clear_secret`; simulated connection test;
- `backup_db` produces a readable DB; rotation;
- events only on commit; idempotency.
Then HTTP/SSE smoke on the development server (port **8778**, `--db data/dev-cockpit-configurazioni-be.db`). Have a security review focused on the secrets path performed (skill `security-review` or subagent) and report its outcome.

## Documentation

ADR `docs/adr/0006-versioned-configuration.md` (settings, prompts and secrets: where they live, precedences, what applies live), `docs/dashboard.md`, `docs/storage.md`, README if startup changes (secrets path). Note in `.scratch/settings/wiki-notes-backend.md` what to record in the wiki (the main session writes it).

## Out of scope

`frontend/`, risk limits (already existing), news sources, DB restore from the UI, users and permissions, adding agents.

## Operational notes

- graphify: `graphify query "<question>"` before reading the sources; Serena for the code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- `claude -p` delegations: only `~/.local/bin/claude-my-combo`, never `free`, and **never** with secrets, `.env` or the secrets file in the prompt. Subagents only Sonnet or Haiku.
- Do not commit `data/*.db*`, `data/backups/`, `nohup.out`, `.serena/`, `graphify-out/` (except the graph if already tracked), `frontend/tsconfig.tsbuildinfo`, `.env`, secrets files.
- Commands: `.venv/bin/python -m pytest -q -p no:cacheprovider`, `.venv/bin/ruff check .`.
