# Office frontend: wiki notes and backend contract

Branch `claude/ufficio-frontend-377c18`. Pages `/ufficio` (overview) and `/ufficio/:agent` (agent view). Code: `frontend/src/features/office/` (types, adapter, hook) and `frontend/src/pages/ufficio/` (UI).

## What it does
- Overview: one "seat" tile per agent (avatar, role, status, current work/ticker, last line, last activity, today's cost and tokens), Costs and tokens tile (Today/7 days/30 days), Recent conversations. Mobile 390: list.
- Agent view: agents and agent chats on the left, conversation + composer in the center (`say`), live tool calls expandable on the right. Assign task (`enqueue_task`) and agent usage in header. Mobile: chat selector, Chat/Tool tabs. Ctrl/⌘B and Ctrl/⌘Alt+B hide side panels (shared layout with Terminal).
- No agent pause, no Bridge backend, no Evaluation.

## Honest sources (`Sourced<T>`)
Every read is `runtime` (endpoint responds), `derived` (rebuilt from real reads + visible note) or `unavailable` (empty state naming the expected endpoint). A 404 "Read endpoint 'x' not found" triggers the fallback. No fake data in production: dev fixtures (`frontend/dev/office-fixtures.ts`) activate only with `COCKPIT_OFFICE_FIXTURES=1` on `vite` serve and don't enter the build (verified on dist).

| Read | Today without office backend | With contract |
|---|---|---|
| `GET /v1/read/agents` | derived from recent cycles (status, model, costs = null, hidden) | runtime |
| `GET /v1/read/chat_topics?agent=` | derived: probes `cockpit` + ticker from cycles and watchlist via `/v1/read/chat` | runtime |
| `GET /v1/read/tool_calls?agent=&cycle=&after=&limit=` | unavailable | runtime |
| `GET /v1/read/usage?agent=&from=&to=` | unavailable (Costs n/d) | runtime |
| SSE `chat.message`, `tool.started`, `tool.called`, `agent.status` | registered, invalidate office queries; until they arrive it refreshes with 30 s refetch and `message.appended`/`cycle.*`/`task.*` | live |

## Proposed shapes (frontend → backend)
See `frontend/src/features/office/types.ts`; normalizers in `api.ts` also accept variants (`params_json`, `params_compacted`, …).
- `agents[]`: `{name, role|null, model|null, status: "working"|"waiting"|"idle"|null, current: {kind, id, ticker, label}|null, last_activity_ts, today: {tokens_in, tokens_out, cost, calls}|null}`
- `chat_topics[]`: `{chat_id, agent, topic, title, ticker, cycle_id, last_message: {author, text, ts}|null, message_count}`; `topic` is the key taken by `say` and `/v1/read/chat` (topic `cockpit` = Luca's chat with the agent).
- `tool_calls[]`: `{id, ts, agent, chat_id, topic, cycle_id, tool, params, result, status: "running"|"ok"|"error", error, duration_ms, compacted: {params, result, at}}`
- `usage[]`: `{agent, tokens_in, tokens_out, cost, calls}` for period `from`/`to` (ISO; frontend sends local midnight for "today").
- SSE events: `tool.started`/`tool.called` with at least `{agent, id}`; `agent.status` with `{agent, status}`; `chat.message` with `{agent, topic}`.

## To report to backend
- `tool_calls` table has no `status` nor `duration_ms`: without them frontend can't show "in progress" nor duration.
- Needs `compacted` flag when retention empties params/result, otherwise block looks empty by mistake.
- Bug: `/v1/read/chat` does `ORDER BY id ASC LIMIT n`, so it returns the **oldest** messages; for a chat it needs `ORDER BY id DESC LIMIT n` then invert (frontend asks 500 for now).
- Cycles list doesn't include messages (only detail): overview reads a few to build recent activity.
- SSE `/v1/events` of synthetic Runtime doesn't send heartbeat: shell stays on "Connecting…" until an event arrives (also in top bar, not just Office). To verify on Runtime side.

## Verifications
- `say` end-to-end on technical_analyst/cockpit: message appears in chat. `enqueue_task`: task created (AMD).
- Typecheck and build green; Impeccable detector `[]`; desktop 1440 and mobile 390 captures in `.impeccable/review/` (not tracked).
- Review, critique and audit executed in a single context (Sonnet/Haiku subagents unavailable): `.scratch/cockpit/review-office.md`.

## Local startup
Synthetic Runtime `uv run python scripts/dev_cockpit_server.py --port 8767 --db data/dev-cockpit-ufficio-fe.db`, Vite `COCKPIT_PORT=5175 COCKPIT_RUNTIME_URL=http://127.0.0.1:8767 npx vite` (real data), with `COCKPIT_OFFICE_FIXTURES=1 COCKPIT_PORT=5176` to see all states.

---

## Wiki notes: Office backend

Summary of changes introduced for Office cockpit (branch `worktree-backend-ufficio`):

## 1. New Read Model endpoints (`/v1/read`)
- `/v1/read/agents`: configured agents overview (`config/office.toml` and `agents` table in `OfficeDB`), with status (`working`, `waiting`, `idle`), `current_task` (ticker and cycle/task id), `last_activity_ts`, `today_tokens_in`, `today_tokens_out`, `today_tokens`, and `today_cost` calculated from `llm_calls` for current UTC day.
- `/v1/read/chat_topics?agent=`: list of agent's topics/channels with `id` (chat_id), `topic`, `title`, optional `ticker` and `cycle_id`, `message_count`, `last_activity_ts`, and last message preview.
- `/v1/read/tool_calls?agent=&cycle=&after=&limit=`: history and stream of tool invocations, with parameters, result, duration in ms, `success` (bool), optional `error`, `topic`, `cycle_id`, and explicit `compacted: bool` (true if compacted by retention).
- `/v1/read/usage?agent=&from=&to=`: LLM call aggregation (`llm_calls`) per agent and period (ISO UTC timestamps), with in/out tokens, cost and call count.

## 2. Live SSE events (`events` table)
Respected single-writer model: events are born in the same write transaction as DB data and published on in-memory bus on commit:
- `chat.message`: emitted on `OfficeDB.append_message` (from `say`, cycles or agent interactions) with full details (agent, topic, author, text, kind, cycle, ts).
- `tool.called`: emitted on `OfficeDB.log_tool_call` (from `AgentEnvironment` or writer) with outcome, duration and cycle.
- `agent.status`: emitted on `OfficeDB.set_agent_status` with status and current task.

## 3. Development scenario
- `scripts/dev_cockpit_scenario.py`: enriched with agents in different states, multiple chats per agent (including Luca conversations and macro/semiconductor theme chats), successful, failed and compacted tool calls, LLM call history.
- `scripts/dev_cockpit_server.py`: added background simulator (`_live_event_simulator`) that periodically emits SSE events to show animated stream in frontend development.
