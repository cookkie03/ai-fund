# Impeccable Brief: Office (confirmed by Luca on 2026-11-22)

Mode: **Operate**. Build path: **code-led**. Visual direction: the one already established and approved (Legend style, `DESIGN.md` and `.impeccable/design.json` on `feat/cockpit-frontend`). It is a new surface within an existing world: no new direction round, the system is extended. Context: `PRODUCT.md`, `docs/frontend.md`, `docs/dashboard.md`.

## Job and audience

Luca enters the autonomous office as **wildcard colleague**. The Office shows him who is working and on what, lets him read every agent conversation and see tool calls live, and lets him intervene: write to an agent, assign them a task. The engine does not wait for him: his words are an opinion the agents weigh.

## Quality references

Claude app (conversation and tool blocks), Slack (agents and conversations as channels), Linear (density with calm, states). Legend style: graphite tiles on near-black background, filled avatars, segmented controls, concentric radii 12/8/6/4.

## Structure (Luca's choice: overview + chat)

1. **Office overview** (entry view): one tile per agent with avatar and role, status (working, waiting, inactive), current task or cycle with ticker, last activity and how long ago, today's cost and tokens. Updates live.
2. **Agent view** (click a tile), three zones like Slack:
   - **left**: the agents (to switch between them) and, under the chosen agent, **their chats**. Each agent has multiple chats (topic): per ticker, per cycle, with Luca, etc. Each chat shows title, last message and when;
   - **center**: the conversation of the chosen chat, Claude-app style, with author of every message (agent, another agent, Luca); at the bottom the field to write (command `say` on the topic);
   - **right**: the **live stream of tool calls** of that agent. Each call is a compact block (tool, main arguments, duration, outcome ok/error) that expands to show complete input and output, as in the Claude app. If the content was compacted by retention, it says so.
3. **Luca's actions**: write in the chat (`say`), assign a task to an agent on a ticker (`enqueue_task`), see costs and tokens per agent (today and period). No agent pause for now.

## States

Loading (skeleton), office stopped (no active agent), agent without chat, empty chat, tool call in progress, failed tool call, content compacted by retention, stream disconnected (visible age), Halt, Runtime unreachable, command rejected (`ok: false` with reasons). Never fake data in production; for development the dev server.

## Responsive

Phone (390 px): overview as list; agent view as Chat/Tool cards, with the agent's chats in a selector. Everything keyboard-usable; panels hide with the same shortcuts as the Terminal.

## Backend needed (in the Runtime)

See `.scratch/cockpit/handoff-backend-office.md`: agent list with status, chats per agent, tool calls, usage and costs, live SSE events, development scenario.

## Out of scope

Working Bridge, agent pause, full Evaluation section (here only costs and tokens per agent), other pages.

## Closing (Impeccable rule)

Unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
