# Assistant and mini Bridge: wiki notes (frontend)

Branch `claude/assistente-frontend-ui-a54415`. Binding contract: `handoff-backend.md`. Here is what to register in the wiki and what the backend is waiting for.

## What to register in the wiki

- **Cockpit home.** `/` and `/assistente` open the Assistant: Luca's conversation with the Bridge. Unknown routes redirect to `/`.
- **Desktop layout** (from 1024 px), like the Office agent view:
  - Conversations on the left, the conversation in the center, Live State on the right;
  - Ctrl/⌘ B and Ctrl/⌘ Alt B close the side panels; separators resize them.
- **Phone layout:** the conversation fills the screen, with compact briefing at the top. Conversations and Live State open as slide-in panels from the header.
- **Reopen bars** (`CollapsedRail`). A hidden panel leaves a 32 px bar with icon, name and shortcut, which reopens with one click. Applies to all pages with shell layout:
  - Terminal: Watchlist, Activity, Orders (with number of orders to approve);
  - Office, agent view: Agents and chat, Tools;
  - Assistant.

  It is a Luca request of 2026-11-23.
- **Briefing:**
  - on a new conversation it is a full masthead: Bridge synthesis, portfolio change, counts, six entries with severity;
  - on an open conversation it reduces to one line that expands in place (Luca's choice);
  - "Ask the Bridge" on an entry sends the entry to the Bridge with the reference as context;
  - "Mark as read" calls `mark_briefing_seen`.
- **Action card:**
  - a capital action proposed by the Bridge starts only with Confirmation, which sends `bridge_action_decide {action_id, decision:"confirm", confirm:true}`; Cancel sends `decision:"dismiss"`;
  - Confirmation is disabled, and says why, if the Runtime is unreachable, if there is Halt on order commands, or if the preview says the Risk Gate would reject it;
  - Risk Gate and Runtime reasons are shown exactly as they arrive;
  - the UI does not distinguish paper and live.
- **Mini Bridge:**
  - it is the shell Bridge panel, on all pages except the Assistant, and shows the same conversations;
  - page context shows as a removable tag ("Terminal Context · AAPL") and accompanies every message;
  - context sources: Terminal `?t`, `/ticker/:symbol`, selected position in Portfolio (`usePageRef`), agent in `/ufficio/:agent`;
  - "Open in Assistant" takes you to the same conversation full screen.
- **Fallback:** until the Runtime exposes the Bridge, Assistant and mini Bridge say which endpoint is missing. Meanwhile you can write to an agent with `@agent`, as before: `say` in the agent's "cockpit" chat.
- **Author color:** `--author-bridge`, mint `oklch(0.85 0.085 168)`, avatar BR. The Bridge is not in `AGENT_IDS`.
- **Dev fixtures:** `COCKPIT_ASSISTANT_FIXTURES`, only on the Vite dev server. Modes can be combined with a comma:
  - `1`: seeded data;
  - `empty`: no conversations and empty briefing;
  - `slow`: reads respond after 2.5 s;
  - `nobudget`: the Bridge has exhausted its budget.

  Fixtures also simulate SSE events of a turn: the words "close"/"reduce" produce an action, "budget" an error, `@agent` a forwarded response, and Stop interrupts the turn. The header shows the "Example data" tag.

## Adapters awaiting the backend

All in `frontend/src/features/bridge/api.ts`, with the exact contract names. A 404 "not found" becomes the `unavailable` state with the endpoint name.

| Adapter | Endpoint | Notes |
|---|---|---|
| `fetchConversations` | `GET /v1/read/bridge_conversations?q&archived&limit` | Bridge availability state for the whole UI |
| `fetchConversation` | `GET /v1/read/bridge_conversation?id&limit` | 404 with different text = nonexistent conversation (`missing`) |
| `fetchActions` | `GET /v1/read/bridge_actions?status` | Live State panel |
| `fetchBriefing` | `GET /v1/read/briefing?since` | masthead and compact line |

Commands (`lib/runtime/types.ts`):

- `bridge_say {conversation_id|null, text, context|null}` → `data.conversation_id`, `data.message_id`;
- `bridge_stop {conversation_id}`;
- `bridge_rename_conversation {conversation_id, title}`;
- `bridge_archive_conversation {conversation_id, archived}`;
- `bridge_action_decide {action_id, decision, confirm}`;
- `mark_briefing_seen {ts}`.

SSE events (registered in `sse.ts` and invalidated in `provider.tsx`): `bridge.message`, `bridge.status` (`{conversation_id, status: thinking|tool|idle, tool}`, drives the in-progress turn line), `bridge.action`, `bridge.conversation`, `briefing.updated`, `tool.finished`.

## Things to verify when the backend arrives

- `bridge.status` must carry `conversation_id` and `tool`: without them, the line "The Bridge uses …" does not appear.
- The action inside the message (`message.action`) must have `preview.ok` and `preview.reasons`: Confirmation disables on `preview.ok === false`.
- `last_message` in the conversation summary: for action messages without text the UI shows the action `summary`, so the backend can leave text empty.
- The 404 of a nonexistent conversation must not contain "Read endpoint … not found", otherwise it is read as Bridge unavailable.

## Verification done

- `npx tsc -b --noEmit` and `npm run build` green.
- Playwright at 1440×900 and 390×844 on every state: load, no conversation, empty briefing, in-progress turn with tool, forwarded response, action to confirm / executed / rejected by Risk Gate / cancelled, budget error, Halt, Runtime unreachable, Bridge endpoint not exposed, panels closed with reopen bars, mini Bridge on Terminal and phone.
- Impeccable:
  - `detect` without results;
  - `first-viewport` ok on main content and main action;
  - finish review done in this session with the degraded procedure, because Sonnet and Haiku subagents answered "model not found";
  - corrections applied: one-line introductory text under the full briefing, "n agents pending", agent names in fixtures;
  - light audit: expanded panel closed made `inert`, touch target ≥ 24 px.
