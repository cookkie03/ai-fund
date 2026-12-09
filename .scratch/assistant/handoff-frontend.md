# Handoff: Assistant page and mini Bridge (frontend, Impeccable, code-led)

Repo `/home/luca/trading-agent`. Start from the page branch **`assistente-frontend`** (created from `main`, contains shell, Terminal, Office, Portfolio and ticker page in Legend style) in your own worktree. Reply in English, concise, action before explanation. At the end of the work: commit on your worktree branch; the merge into `assistente-frontend` and the PR toward `main` are done by the main session.

## To read before

`.scratch/assistant/brief.md` (Luca's decisions), **`.scratch/assistant/handoff-backend.md` (binding JSON contract)**, `PRODUCT.md`, `DESIGN.md`, `docs/frontend.md`, `.impeccable/design.json`, `.impeccable/surfaces/` (briefs of pages already built), the code of `frontend/src/shell/` (especially `bridge.tsx`, `shell-state.tsx`, `app-shell.tsx`, `nav.ts`), `frontend/src/features/office/` and `frontend/src/features/dossier/` (model for adapters, honest sources, confirmable commands).

## What to build

1. **Assistant page** (`/` and `/assistente`; today `/` redirects to the Terminal, in `App.tsx`; in `nav.ts` mark the page as built). Three zones together:
   - **Conversations list** on the left, like the Claude app: new conversation, search, rename, archive, in-progress turn indicator and pending actions indicator.
   - **Briefing** at the top of the page (`/v1/read/briefing`): Bridge synthesis, portfolio change, counts, recent entries with severity. Each entry has "Ask the Bridge", which opens or continues a conversation with that reference in the context. "Mark as read" → `mark_briefing_seen`. The briefing takes little space when there is nothing new and compresses when the conversation is active.
   - **Conversation** in the center: Luca messages, Bridge messages and forwarded agent replies (`agent_relay`, with the agent avatar), clickable references (ticker → `/ticker/:symbol`, position and order → Portfolio, proposal → Office, agent → `/ufficio/:agent`), live turn state (`bridge.status`: thinking, using tool X), Stop button, readable errors. **Action cards**: command in words, readable payload, Risk Gate preview with verbatim reasons, "Confirm" and "Cancel"; confirmation uses the same explicit confirmation schema as Portfolio actions (`bridge_action_decide` with `confirm:true`); executed, rejected with reasons, cancelled states. Composer with Enter, newline with Shift+Enter, and `@agent` asking the Bridge to write to that agent.
   - **Live state side panel** on the right, from existing reads: portfolio value and today's P&L, cash, agents at work, proposals pending PM, pending Bridge actions, Halt, Runtime connection.
2. **Mini Bridge everywhere.** The shell Bridge panel (`shell/bridge.tsx`) becomes the same Assistant conversation: shows the current conversation (or the last one), allows changing it or opening a new one, and sends with `context: {page, ticker, ref}` of the open page (Terminal with ticker, ticker page, Portfolio with selected position, Office with agent). On the Assistant page the shell panel does not duplicate. Remove the "not yet active" warning when the Runtime exposes Bridge reads; until then, keep the current fallback `@agent` → `say` in topic `cockpit` with an "unavailable" state naming the missing endpoint.
3. **Phone 390 px:** Assistant with full-screen conversation, conversations list and live state in sheets; compact briefing at the top.

## Environment

Headless Linux PC (`192.168.68.107`, user `luca`); Luca uses a MacBook and wants the full Impeccable experience (`IMPECCABLE_QUESTION_FORCE=1`). Ports: synthetic Runtime **8773** (`uv run python scripts/dev_cockpit_server.py --port 8773 --db data/dev-cockpit-assistente-fe.db`), Vite **5180** (`COCKPIT_PORT=5180 COCKPIT_RUNTIME_URL=http://127.0.0.1:8773 npx vite`); check with `ss -ltn`. If you symlink `node_modules` from outside the worktree, Vite may give a 403 on the font: it is harmless. Luca's commands on the Mac:

```bash
ssh -N -L 5180:127.0.0.1:5180 luca@192.168.68.107
```
```bash
open http://127.0.0.1:5180/
```

## Decisions already made

Mode **Operate**, build **code-led**, world **Legend**: extend `DESIGN.md`, no new direction. References: Claude app for conversations and composer, Linear for density and lists, briefing like the header of a professional morning report (not a tile dashboard). The Bridge is a colleague, not an assistance chatbot: no fake greetings or emojis. The Risk Gate is sovereign: the Bridge proposes, Luca confirms, the Runtime rechecks.

## Impeccable flow

`impeccable context --target frontend/src` once, `reference/new-work.md`, surface brief for Assistant and mini Bridge, `reference/craft-floor.md` before every UI change; build with all states (load, no conversation, empty briefing, in-progress turn, tool in use, agent_relay, pending / executed / rejected by Risk Gate / cancelled action, budget error, Halt, Runtime unreachable, Bridge endpoint not yet exposed), desktop and 390 px; verify with first-viewport, `impeccable detect`, Playwright, finish review, critique, audit and `DESIGN.md` update. If subagents don't respond, inline evaluations per rubric and report it.

## Dependencies

The backend is built in parallel by another session on branch `assistente-frontend`. Until it exists: typed adapters **with exactly the contract names**, "unavailable" states naming the endpoint, no fake data in production; fixtures only behind a dev server variable (`COCKPIT_ASSISTANT_FIXTURES`, like `COCKPIT_OFFICE_FIXTURES` and `COCKPIT_TICKER_FIXTURES` in `vite.config.ts`). Fixtures must cover every state listed above, including simulated SSE events of a turn.

## Operational notes

- graphify: `graphify query "<question>"` before reading sources; `graphify update .` after changes. Serena for code.
- Ignore `openbb-ui/` and `telegram-claude/`.
- Delegations `claude -p`: only `~/.local/bin/claude-my-combo`, never `free`. Subagents only Sonnet or Haiku.
- Do not touch `runtime/`, `storage/`, `workflows/`, `tools/`, `execution/`, `scripts/`, `config/`, `prompts/`.
- Do not commit `data/*.db*`, `.serena/`, `frontend/tsconfig.tsbuildinfo`.
- Checks: `npx tsc -b --noEmit` and `npm run build` in `frontend/`.
- Annotate in `.scratch/assistant/wiki-notes-frontend.md` what to register in the wiki and which adapters await the backend.
