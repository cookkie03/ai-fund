# Brief: Assistant page and Bridge agent

Luca's decisions of 2026-11-23, completing those of 2026-11-20 (wiki `system/interface/frontend-module.md`, section "Cockpit pages"). Page branch: **`assistente-frontend`** (backend and frontend together, PR toward `main` with green CI).

## What it is

The Assistant is the cockpit home (`/`, today redirects to the Terminal; also `/assistente`). It is the place where Luca talks in natural language with the **Bridge agent**, Luca's peer inside the office: it reads everything, talks to every agent and uses the same UI commands. The engine remains 100% autonomous: the Bridge is not an approval queue, it is the colleague Luca asks "what happened", "why did the PM reject NVDA", "ask the Technical to review AMD levels", "halve MSFT".

## Decisions

1. **The Bridge is built now**, in the Runtime: a real agent (`bridge`), with its own tools, costs and budget like the others. It supersedes the "UI now, agent later" of 2026-11-20.
2. **Three home zones together:**
   - **Briefing** at the top: what happened since the last visit (executed trades, proposals pending PM decision and decided, alerts, Halt, portfolio changes, dossier changes, agent errors), with a synthesis written by the Bridge. Each entry can be asked of the Bridge ("explain this").
   - **Conversation** in the center.
   - **Live side panel**: portfolio (value, today's P&L, cash), office (agents at work, proposals pending PM), Halt and connection.
3. **Multiple conversations**, like the Claude app: list on the left, new conversation per topic, search, rename, archive.
4. **Mini Bridge everywhere:** the shell Bridge panel (already present on every page) becomes the same Assistant conversation, and passes the Bridge the context of the open page (page, ticker, position, proposal).

## Rules that don't change

- Single Runtime writer, SQLite source of truth, commands with `Idempotency-Key` and `X-Actor`, events in the same transaction.
- The **Risk Gate is sovereign**. Everything touching capital (approving orders, closing or reducing positions, modifying stop and target, deciding proposals, Halt/Resume, risk limits) the Bridge **proposes as an action** and executes only after Luca's explicit confirmation in the UI (`confirm: true`), through the same handler as the original command. No-capital actions (watchlist, dossier notes, agent messages, tasks, data refresh, annotations) the Bridge executes itself and says so.
- Luca's opinion (even through Bridge) is an opinion agents weigh, not an order: the ticker proposes, the PM decides.
- No paper/live distinction in the UI.

## Out of scope for now

Luca's long-term preference memory, voice, push notifications, Bridge on Telegram, News and Settings pages.
