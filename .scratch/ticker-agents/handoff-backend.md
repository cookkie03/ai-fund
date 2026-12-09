# Handoff: ticker agents and ticker card (backend)

Repo `/home/luca/trading-agent`. Start from updated `feat/cockpit-frontend`, in your own worktree or branch (`ticker-agents-backend`). Reply in English, concise, action before explanation. At the end: green tests, clean ruff, `graphify update .`, commit and push on your branch, not on `feat/cockpit-frontend` (the merge is decided by Luca).

**Coordination:** the Portfolio backend (branch `portafoglio-backend`) touches `runtime/queries.py`, `runtime/commands.py`, `storage/office_db.py` and the dev scenario. If it's already merged into `feat/cockpit-frontend`, start from there; otherwise keep changes to those files small and localized and report possible conflict points in the report.

## Objective

Implement the decision in `.scratch/ticker-agents/brief.md` (read it first): an intermediate level of **Ticker Agents** between PM and specialists, and the **Ticker Card** (investment state) as a persistent, structured, versioned document exposed by the Runtime to the cockpit.

## To read

- Wiki (`/home/luca/trading-agent-wiki/wiki/`): `system/orchestration/parallelism-design.md` (funnel decision, alternative A and B/C), `system/investment/investment-state-template.md` (fields, CORE first), `system/investment/state-schemas.md`, `system/investment/rating-scoring.md`, `system/foundation/ideas-log.md` ("Single Ticker Agent"), `system/agents/agent-memory.md`.
- Repo: `.scratch/agent-mvp/spec.md` (current engine), `docs/adr/0003-single-writer-event-driven-runtime.md`, `docs/dashboard.md`, `workflows/office.py`, `workflows/cycle.py`, `tools/environment.py`, `tools/schemas.py`, `storage/office_db.py` (`ticker_state`), `config/office.toml`, `config/office_settings.py`, agent prompts.

**Step 0:** search code and wiki for every existing trace of the idea (evaluator, per-ticker agent, ticker card, `research_state`) and restart from that instead of duplicating it. Report what you found.

## What to build

1. **Roles.**
   - **Ticker agent**: persistent identity `ticker:<SYM>` (e.g. `ticker:NVDA`), one per ticker in portfolio or under analysis, created on first cycle opening on the ticker. Single configuration `[agents.ticker_agent]` in `config/office.toml` (endpoint, model, effort). Executes the Analysis cycle: writes to specialists in the ticker chat, collects analyses, writes thesis and coefficients in the card, **submits a proposal** to the PM. Cannot create orders.
   - **Portfolio Manager**: receives proposals, evaluates them with portfolio context (positions, cash, sector exposure, constraints, other open proposals) and decides: `accept` (with possible resizing), `defer` (with future check date), `reject`, `ask` (questions to the ticker agent). Only `accept` generates the deterministic Draft → Risk Gate → approval queue. PM continues to open cycles (Scheduled tasks) and receive Luca's messages.
   - Specialists unchanged. `subagent` unchanged.
   - Existing rules preserved: Cycle Budget, `max_parallel`, Scheduled task merging, deterministic auto-deferral with notice if ticker agent or PM fails, chat compaction at each cycle, one-line lesson on previous outcome (now written in the card).
2. **Ticker Card.** Evolve `ticker_state` into a structured, versioned card (tables or versioned JSON, choose and motivate). Each fact has `author`, `ts`, `reference_date`, `confidence` (0–1 or null), `status` (`active` | `stale` | `superseded`). Written only through agent tools and Runtime commands, never manually. Deterministic `stale` marking beyond a configurable threshold per section. Version history remains readable. `GET /v1/read/ticker_state` continues to work (alias or adaptation) for the current Terminal.
3. **Agent tools.** Ticker agent: read and write card (thesis, pro/con, catalysts, next check), write to specialists, `submit_proposal`. PM: read open proposals and cards, `decide_proposal`. Specialists: current tools write into their card sections. All tools log calls and costs as today.
4. **Luca commands** (with `Idempotency-Key`, `X-Actor`): `add_dossier_note {ticker, text}` (Luca-signed note in the card, read by agents as a senior colleague's opinion); `decide_proposal` also available to Luca with `confirm:true` (same path as PM, Risk Gate sovereign).
5. **SSE events** (`events` table, from the real write point): `dossier.updated {ticker, version, sections}`, `proposal.submitted`, `proposal.decided`, and `agent.status` also for ticker agents.

## Contract (binding: frontend uses exactly these names)

If you change it, update this file and `docs/dashboard.md` in the same commit and write it in the report. Percentages as fractions, timestamps ISO UTC.

- `GET /v1/read/agents`: add to each element `kind: "core" | "ticker"`, `ticker` (only for `kind: "ticker"`, otherwise `null`), `supervisor` (`"portfolio_manager"` for ticker agents, `null` for others). Current fields unchanged.
- `GET /v1/read/dossier?ticker=` →
  ```
  {ticker, version, updated_ts, updated_by, status: "idle"|"analyzing"|"proposed"|"approved"|"declined"|"monitoring",
   identity: {name, sector, industry, market_cap, currency, current_price, as_of},
   portfolio: {invested, qty, position_weight, avg_entry_price, unrealized_pnl, sector_exposure, cash_fraction},
   desks: [{agent, section, text, ts, reference_date, confidence, status}],
   thesis: {direction, conviction, pro: [str], contro: [str], time_horizon, catalysts: [{text, date}], next_check_date, author, ts} | null,
   proposal: {id, status, k_entry, k_stop, k_tp, entry_price, stop_price, target_price, sizing_fraction, risk_reward, submitted_ts} | null,
   risk: {verdict, rationale, guardrails: [{rule, ok, detail}]} | null,
   decisions: [{ts, actor, action, reason, cycle_id}],
   lessons: [{ts, text, exit_reason}],
   notes: [{id, author, text, ts}],
   stale_count}
  ```
- `GET /v1/read/dossier_history?ticker=&limit=` → `[{version, ts, author, sections_changed: [str]}]`
- `GET /v1/read/proposals?status=&ticker=&limit=` → `[{id, ticker, agent, status: "pending"|"accepted"|"deferred"|"rejected"|"asked", direction, conviction, sizing_fraction, risk_reward, submitted_ts, decided_ts, decided_by, reason, cycle_id}]`
- `GET /v1/read/dossiers?limit=` → summary for Office and lists: `[{ticker, status, direction, conviction, proposal_status, updated_ts, stale_count, invested}]`

## Development scenario

Extend `scripts/dev_cockpit_scenario.py` / `dev_cockpit_server.py`: 4–6 ticker agents in different states (under analysis, awaiting PM, inactive), cards populated with multiple specialist contributions and at least one `stale` fact, `pending`, `accepted`, `deferred` proposals, a Luca note, decision history and lessons. Never used in production.

## Verification

Test-first (skill `tdd`). Scripted LLM backend engine tests: ticker agent cycle → proposal → PM decision → Draft → Risk Gate; `defer` and `ask`; ticker agent failure (auto-deferral); two tickers in parallel without mixing chats and cards; `stale` marking; versioning; events published only at commit; `add_dossier_note` read by agent at next cycle. Then real HTTP/SSE smoke test on dev server (port **8772**, `--db data/dev-cockpit-ticker-be.db`).

## Documentation

New ADR `docs/adr/0004-ticker-agents.md` (context, decision, consequences), update `.scratch/agent-mvp/spec.md` where behavior changes, `docs/dashboard.md` (endpoints, commands, events). Annotate in `.scratch/ticker-agents/wiki-notes-backend.md` what to register in the wiki (main session writes it).

## Out of scope

`frontend/`, universe screening and automatic priority queue (leave hooks), per-ticker workspace with files and git, RAG.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; Serena for code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not commit `data/*.db*`, `nohup.out`, `.serena/`, `graphify-out/` (except graph if already tracked), `frontend/tsconfig.tsbuildinfo`.

## Frontend proposal: `decide_proposal` payload (to confirm)

Contract fixes only `confirm:true`. Frontend (branch `claude/ticker-agents-frontend-df5ea6`) sends, **as proposal**:

```json
{ "proposal_id": 412, "action": "accept|defer|reject|ask", "reason": "mandatory text",
  "confirm": true, "sizing_fraction": 0.03, "next_check_date": "2026-11-24" }
```

- `sizing_fraction` only with `accept` and only if Luca resizes; `next_check_date` only with `defer`.
- Expected response: standard command envelope; refusals in `reasons[]` (shown verbatim). Frontend doesn't read other response fields: updated state arrives from `proposal.decided` and reads.
- If backend chooses different names, change only `frontend/src/lib/runtime/types.ts` (`decide_proposal`) and `frontend/src/features/dossier/decide-proposal.tsx`.
