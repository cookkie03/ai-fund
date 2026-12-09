# Handoff: Office cockpit page (Impeccable, code-led)

Repo `/home/luca/trading-agent`, starting branch `feat/cockpit-frontend` (ex `docs/agent-restart`, contains shell and Terminal in Legend style). Reply in English, concise, action before explanation. At the end: commit and push on your branch (not on `feat/cockpit-frontend`: the merge is decided by Luca).

## To read before

`PRODUCT.md`, `docs/frontend.md` (binding rules, refinement and Legend style sections), `.scratch/cockpit/brief-office.md` (brief confirmed by Luca), `DESIGN.md` and `.impeccable/design.json` (Legend system already approved), `docs/dashboard.md` (Runtime API), the shell and Terminal code in `frontend/src/`.

## Environment: read carefully

Claude runs on a headless Linux PC (`192.168.68.107`, user `luca`); Luca uses the Claude app on a MacBook. **Luca wants the full Impeccable experience.** Every page to open must be served here (for Impeccable `IMPECCABLE_QUESTION_FORCE=1`) and Luca must be given the command to run on the Mac:

```bash
ssh -N -L 5174:127.0.0.1:5174 luca@192.168.68.107
```

then `open http://127.0.0.1:5174/ufficio`. Dev server with fake data: `uv run python scripts/dev_cockpit_server.py --port 8766 --db data/dev-cockpit-ufficio.db`, Vite on 5174 with proxy to 8766.

## Decisions already made (do not reopen)

- Mode **Operate**, build **code-led**, existing **Legend** world: extend `DESIGN.md` system, no new direction. References: Claude app, Slack, Linear.
- Structure: office overview, then three-zone agent view (agents and their **multiple chats**, conversation, tool stream with expandable blocks). Actions: write (`say` on topic), assign a task (`enqueue_task`), costs and tokens per agent. Details in brief.
- The jack-of-all-trades colleague: Luca reads and writes the same agent environments via Runtime; every message shows its author.
- Stack and components already present in `frontend/`: reuse shell, typed `/v1` client, SSE with replay, states, shortcuts and resizable Terminal layout.

## Impeccable flow

1. `.claude/skills/impeccable/scripts/impeccable context --target frontend/src` once, then `reference/new-work.md` for a new surface in an existing world; Office surface brief with `impeccable surface-brief write`.
2. Read `reference/craft-floor.md` before every UI change.
3. Build overview, agent view, tool stream, actions and all brief states, desktop and 390 px.
4. Verify: `impeccable first-viewport ... --capture .impeccable/review` (desktop and 390 px), `impeccable detect`, Playwright screenshots, then finish review, `/impeccable critique` and `/impeccable audit` and `DESIGN.md` update. If subagents don't respond, run inline evaluations per rubric.

## Backend dependencies

Another session adds to Runtime `agents`, `chat_topics`, `tool_calls`, `usage`, SSE events `chat.message`, `tool.called`, `agent.status` and dev scenario (`.scratch/cockpit/handoff-backend-office.md`). Until it's on your branch: build with existing endpoints (`chat`, `say`, `enqueue_task`, `cycles`, `cycle`) and put missing data behind typed adapters with backend handoff contracts; no invented data in production. When backend branch is ready, ask Luca whether to merge it.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; `graphify update .` after changes.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only with `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not touch backend (`runtime/`, `storage/`, `scripts/`): the other session does it.
- Wiki and docs are updated by main session: annotate in `.scratch/cockpit/wiki-notes-office.md` what to register in the wiki.
