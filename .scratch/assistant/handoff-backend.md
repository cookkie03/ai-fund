# Handoff: Bridge agent and Assistant reads (backend)

Repo `/home/luca/trading-agent`, branch **`assistente-frontend`** (the page branch, already created from `main` and pushed; contains Assistant backend and frontend). Work on the main checkout on that branch, or in a worktree with a branch derived from it. Reply in English, concise, action before explanation. At the end of the work: green tests, clean ruff, `graphify update .`, commit and push on `assistente-frontend`. Do not open the PR and do not merge into `main`: the main session does that after the frontend.

**Coordination:** in parallel a frontend session works in its own worktree and touches only `frontend/`. You do not touch `frontend/`. The contract below is binding for both.

## Goal

Implement the **Bridge agent** described in `.scratch/assistant/brief.md` (read it first): a real Runtime agent, Luca's interlocutor, with multiple conversations, read tools over the whole office, messages to agents, UI commands (capital-touching ones only as confirmable actions), plus **briefing** reads for the home.

## To read

- Wiki (`/home/luca/trading-agent-wiki/wiki/`): `system/interface/frontend-module.md` (cockpit pages, jack-of-all-trades), `system/foundation/decision-log.md` (2026-11-20 and 2026-11-22), `system/agents/` (agent roles and memory; look for "Configuration & State Agent", the old Bridge name).
- Repo: `AGENTS.md`, `docs/adr/0003-single-writer-event-driven-runtime.md`, `docs/adr/0004-ticker-agents.md`, `docs/dashboard.md`, `docs/office-engine.md`, `.scratch/agent-mvp/spec.md`, `runtime/commands.py`, `runtime/handlers.py`, `runtime/core.py`, `runtime/queries.py`, `runtime/http.py`, `runtime/events.py`, `runtime/jobs.py`, `workflows/office.py`, `tools/environment.py`, `tools/schemas.py`, `storage/office_db.py`, `config/office.toml`, `config/office_settings.py`, `prompts/`.

**Step 0:** search code and wiki for every trace of the idea (Bridge, "Configuration & State Agent", topic `cockpit`, inbox) and restart from that. Report what you found.

## What to build

1. **Agent `bridge`.** Configuration `[agents.bridge]` in `config/office.toml` (endpoint, model, effort `high`, daily budget), prompt `prompts/bridge.md` (in English: Luca's colleague, concise, cites sources with references, distinguishes facts from opinions, does not promise outcomes, remembers the Risk Gate decides). Costs and calls in `llm_calls` like the others; appears in `GET /v1/read/agents` with `kind: "core"`, `supervisor: null`.
2. **Bridge turns.** A Luca message (`bridge_say`) queues a turn; the turn runs in the Runtime worker (never in the HTTP thread), with per-turn budget and tool step limit. Only one active turn per conversation; messages arriving during a turn enter the next turn. `bridge_stop` interrupts the turn at the next step. Model or budget errors become a readable `kind: "error"` message, never a hanging turn.
3. **Bridge tools** (registered and logged like the others, with calls visible in `tool_calls` with `agent = "bridge"`):
   - **Read**: portfolio and positions, orders, trades, performance, risk limits and their history, dossiers and proposals, agents and their state, any agent's chat (paginated), tool calls, costs, watchlist, chart annotations, prices and indicators (same reads as the agent environment), inbox, recent events, briefing. Compact results: the Bridge summarizes, never pastes full tables.
   - **Messages to agents**: `message_agent {agent, topic, text}` writes to the agent's chat with author `bridge` and note "on behalf of Luca". If the agent replies in that chat, the reply re-enters the Bridge conversation as message `kind: "agent_relay"` and starts a synthesis turn. The message to the PM follows the current `Say` rule (creates a Scheduled task).
   - **No-capital actions**, executed immediately with actor `bridge` and cited in the reply: `add_watchlist`, `remove_watchlist`, `add_dossier_note` (signed "Bridge for Luca"), `enqueue_task`, `refresh_data`, `upsert_annotation`, `strike_annotation`, `mark_inbox_read`.
   - **Capital actions**, proposals only: `propose_action {command, payload, summary}` with `command` in `approve_order`, `reject_order`, `close_position`, `modify_exit`, `decide_proposal`, `halt`, `resume`, `update_risk_limits`. The Runtime immediately validates the payload with the command's Pydantic model and, where available, performs the `dry_run`/preview (e.g. `PositionExits`, Risk Gate) to show Luca the expected outcome; saves the action as `pending`. No execution without `bridge_action_decide`.
4. **Briefing.** Deterministic read of what happened since `since` (default: last `mark_briefing_seen`, otherwise 24 h): executed trades, orders pending approval, pending and decided proposals, alerts, Halt/Resume, portfolio value changes, dossier changes, agent errors or failures, limit changes. The `summary_text` is written by the Bridge (a short turn, cached per `since` and invalidated by new relevant events, with cost tracked); if missing or budget exhausted, `summary_text: null` and the entries suffice.
5. **Luca commands** (with `Idempotency-Key`, `X-Actor`, envelope `{ok, data, reasons}`):
   - `bridge_say {conversation_id: int|null, text, context: {page, ticker, ref: {type, id}}|null}` → `data: {conversation_id, message_id}`. With `conversation_id: null` creates the conversation; the provisional title is the first words, then the Bridge replaces it with a short one after the first turn.
   - `bridge_rename_conversation {conversation_id, title}`, `bridge_archive_conversation {conversation_id, archived: bool}`, `bridge_stop {conversation_id}`.
   - `bridge_action_decide {action_id, decision: "confirm"|"dismiss", confirm: bool}`: `confirm` must be `true` for `decision: "confirm"`. Executes the original command **from the same handler** with actor `luca` (via Bridge), re-running all validations (Halt, Risk Gate, limits, current state: if the position is meanwhile closed or the order is no longer pending, rejects with the reason). The outcome returns to the conversation and the Bridge comments it in a short turn. It is a network command if the original command is (`is_network_cmd` in `runtime/core.py`).
   - `mark_briefing_seen {ts}`.
6. **SSE events** (table `events`, from the real write point, published at commit): `bridge.message {conversation_id, message}`, `bridge.status {conversation_id, status: "thinking"|"tool"|"idle", tool: str|null}`, `bridge.action {conversation_id, action}` (created or status changed), `bridge.conversation {conversation}` (created, renamed, archived), `briefing.updated {since}`. While at it, emit `tool.started` and `tool.finished` for all agents if only little is missing (today only the outcome exists): useful for the Office and Bridge state.

## Contract (binding: the frontend uses exactly these names)

If you change it, update this file and `docs/dashboard.md` in the same commit and write it in the report. Percentages as fractions, timestamps ISO UTC.

```
Message = {id, conversation_id, author: "luca"|"bridge"|<agent id>, kind: "text"|"agent_relay"|"action"|"error",
           text, ts, context: {page, ticker, ref}|null,
           refs: [{type: "ticker"|"order"|"position"|"proposal"|"cycle"|"agent"|"trade", id, label}],
           action: Action|null}
Action  = {id, command, payload, summary, capital: true, status: "pending"|"confirmed"|"dismissed"|"executed"|"failed",
           preview: {ok, reasons: [str], detail}|null, result_reasons: [str], decided_ts|null, decided_by|null}
```

- `GET /v1/read/bridge_conversations?limit=&q=&archived=` → `[{id, title, created_ts, updated_ts, message_count, status: "idle"|"thinking", archived, last_message: {author, text, ts}|null, pending_actions}]`, sorted by `updated_ts` descending; `q` searches in title and text.
- `GET /v1/read/bridge_conversation?id=&limit=&before=` → `{id, title, created_ts, updated_ts, status, archived, messages: [Message]}` with the last `limit` messages in chronological order (default 100); `before` = id to paginate backward.
- `GET /v1/read/bridge_actions?status=` → `[Action & {conversation_id}]` (to show pending actions even outside the conversation).
- `GET /v1/read/briefing?since=` →
  ```
  {since, generated_ts, summary_text|null, summary_ts|null,
   portfolio: {value, change, change_fraction}|null,
   counts: {trades, orders_pending, proposals_pending, proposals_decided, alerts, agent_errors},
   items: [{id, type: "trade"|"order_pending"|"proposal_pending"|"proposal_decided"|"alert"|"halt"|"resume"|"dossier"|"agent_error"|"risk_limits",
            ts, title, detail|null, ticker|null, ref: {type, id}|null, severity: "info"|"attention"|"critical"}]}
  ```
  `items` from the most recent, max 50; `id` stable (for "ask the Bridge about this entry").

The live state of the side panel the frontend composes from existing reads (`portfolio`, `positions`, `health`, `agents`, `proposals`): no new endpoint.

## Development scenario

Extend `scripts/dev_cockpit_scenario.py` / `dev_cockpit_server.py`: 3–4 Bridge conversations (one with an `agent_relay` from Technical, one with a `pending` `close_position` action with preview, one with an `executed` action and one `dismissed`, one archived), a briefing with entries of each type and `summary_text`. In development the Bridge replies with a **scripted backend LLM** (deterministic, no network calls) so that `bridge_say` actually produces a turn with a tool call, a message, and, on keywords like "close", a proposed action. Never used in production.

## Verification

Test-first (skill `tdd`), scripted backend LLM:
- `bridge_say` creates conversation and turn; the turn reads with tools and replies; `bridge.status` goes from `thinking` to `idle`.
- Two conversations in parallel do not mix messages or context; a second message during a turn enters the next one.
- `message_agent` writes to the agent's chat; the agent's reply returns as `agent_relay`; the message to the PM creates the Scheduled task.
- Non-capital action executed immediately with actor `bridge`; capital action stays `pending` with preview; `bridge_action_decide` without `confirm:true` rejected; with confirmation it executes from the same handler; Halt and Risk Gate block it as they would from the UI; state changed meanwhile → `failed` with reason; `dismiss` does nothing.
- The Bridge cannot directly call a capital command (negative test on the tool registry).
- Budget exhausted → `error` message, no hanging turn; `bridge_stop` interrupts.
- Briefing: correct entries from `since`, `mark_briefing_seen` moves the default, `summary_text: null` without budget.
- Events published only at commit; command idempotency.
Then real HTTP/SSE smoke test on the development server (port **8774**, `--db data/dev-cockpit-assistente-be.db`): conversation, turn, proposed and confirmed action, events seen with `curl -N /v1/events`.

## Documentation

ADR `docs/adr/0005-bridge-agent.md` (context, decision, consequences: why capital actions go through confirmation and the same handler), `docs/dashboard.md` (endpoint, commands, events), `docs/office-engine.md` where the engine changes. Annotate in `.scratch/assistant/wiki-notes-backend.md` what to register in the wiki (the main session writes it).

## Out of scope

`frontend/`, Luca's long-term preference memory, voice, notifications, Telegram, News and Settings pages.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; Serena for code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not commit `data/*.db*`, `nohup.out`, `.serena/`, `graphify-out/` (except the graph if already tracked), `frontend/tsconfig.tsbuildinfo`.
- Commands: `.venv/bin/python -m pytest -q -p no:cacheprovider`, `.venv/bin/ruff check .`.
