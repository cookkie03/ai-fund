# Handoff: Runtime backend for the Office cockpit page

Repo `/home/luca/trading-agent`, starting branch `feat/cockpit-frontend` (ex `docs/agent-restart`). Reply in English, concise, action before explanation. At the end of the work: green tests, clean ruff, `graphify update .`, commit and push on your branch.

## Why

The next cockpit page is the Office (`.scratch/cockpit/brief-office.md`): agents overview, multiple chats per agent, live tool call stream, costs and tokens. The frontend reads and writes through the Runtime like the agents ("jack-of-all-trades colleague"). Current API: `docs/dashboard.md`. Architecture: `docs/adr/0003-single-writer-event-driven-runtime.md`. Tables `llm_calls` and `tool_calls` already exist in `storage/office_db.py` (written via `storage/registry.py`), but they are not exposed.

## What to do (test-first, skill `tdd`)

1. **Agents**: `GET /v1/read/agents`: for every configured agent (`config/office.toml`) name, role, model, status (`working` / `waiting` / `idle`), current task or cycle with ticker, last activity (timestamp), today's cost and tokens.
2. **Chats per agent**: `GET /v1/read/chat_topics?agent=` with that agent's topics (id, readable title, ticker or cycle if present, last message, timestamp, message count). Verify that `/v1/read/chat?agent=&topic=` and the `say` command already cover reading and writing on a specific topic; if something is missing, add it.
3. **Tool calls**: `GET /v1/read/tool_calls?agent=&cycle=&after=&limit=`: tool, arguments, result, duration, outcome, error, timestamp, cycle and topic if known. If retention has compacted input or output, an explicit field says so (no silent `null`).
4. **Usage and costs**: `GET /v1/read/usage?agent=&from=&to=` aggregated from `llm_calls` (in and out tokens, cost, call count) per agent and period.
5. **Live SSE events**, in `events` table: `chat.message`, `tool.called` (with outcome and duration; also a start event if useful), `agent.status`. Respect single-writer model: events are born when Runtime really records the data, not from polling. Check how `storage/registry.py` buffer writes and choose the right point.
6. **Development scenario**: extend `scripts/dev_cockpit_scenario.py` (and `scripts/dev_cockpit_server.py`) with agents in different states, multiple chats per agent with agent and Luca messages, successful, failed and compacted tool calls, usage and costs, and some periodic live events so the frontend sees the stream moving. Never used in production.
7. Update `docs/dashboard.md` (endpoints, events).

## Out of scope

Bridge agent, agent pause, full Evaluation section, CORS (frontend uses Vite proxy), modifications to `frontend/`.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only with `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not commit `data/*.db*`, `nohup.out`, `.serena/`, `graphify-out/` (except graph if already tracked), `frontend/tsconfig.tsbuildinfo`.
- You work in a worktree: another session builds the Office page in `frontend/` in parallel; don't touch `frontend/`. Don't push to `feat/cockpit-frontend`: the merge is decided by Luca.
