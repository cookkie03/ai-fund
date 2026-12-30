# 0005. Bridge Agent and Cockpit briefing

Note: `office.toml`, the Python files and Pydantic are superseded by [ADR 0012](0012-one-language-typescript.md).

- **Status**: Accepted
- **Date**: 2026-11-23
- **Author**: Backend team

## Context

The Trading Office is a 100% autonomous engine, governed by the Risk Gate. With the cockpit evolving toward a collaborative workspace where Luca is a member of the office on par with the agents, a central interlocutor was needed, capable of conversing in natural language, querying the state of the whole office, relating to specialist agents and preparing operational interventions requested by Luca.

Initially hypothesized as a post-MVP "Configuration & State Agent", the 2026-11-20 decision and the Assistant specs anticipated its construction within the main Runtime.

## Decision

1. **`bridge` agent native in the Runtime**:
   - The `bridge` agent (`kind: "core"`, `supervisor: null`) is introduced, configured in `config/office.toml` and `config/office_settings.py` with a dedicated prompt in English (`prompts/bridge.md`).
   - Turns run in the Runtime's async worker thread (never in the HTTP thread), with step budget per turn, blocking of concurrent calls per conversation and daily cost limit (`daily_budget`).
   - Commands dedicated to Luca: `bridge_say`, `bridge_rename_conversation`, `bridge_archive_conversation`, `bridge_stop`, `bridge_action_decide`.

2. **Full read access and compact synthesis**:
   - The Bridge has read tools on portfolio, positions, orders, trades, risk limits, cards (dossier), proposals, agent chats, tool calls, costs/tokens, watchlist, annotations, market data (OHLCV, indicators), inbox, events and briefing.
   - Results returned to the model are synthetic and compact to favor dense and readable responses.

3. **Bidirectional channel to agents (`message_agent`)**:
   - The Bridge can write to any agent (`message_agent`) with prefix `[On behalf of Luca]`.
   - If the agent replies in that chat, the response is deterministically captured and inserted into the Bridge conversation with `kind: "agent_relay"`, starting a synthesis turn for Luca.
   - A message destined for the Portfolio Manager concurrently generates a Scheduled task on the ticker, preserving activation invariants.

4. **Rigid separation between capital-free and capital actions**:
   - **Capital-free actions** (`add_watchlist`, `remove_watchlist`, `add_dossier_note`, `enqueue_task`, `refresh_data`, `upsert_annotation`, `strike_annotation`, `mark_inbox_read`): executed immediately by the Bridge with actor `bridge`.
   - **Capital actions** (`approve_order`, `reject_order`, `close_position`, `modify_exit`, `decide_proposal`, `halt`, `resume`, `update_risk_limits`): **no direct execution tool exists in the agent registry**. The Bridge can only invoke `propose_action`, which validates the payload with the command's Pydantic model, performs the `dry_run`/preview and saves the action with status `pending`.

5. **Execution from the same handler with Luca's confirmation**:
   - The pending action is executed only if Luca sends `bridge_action_decide` with `decision: "confirm"` and `confirm: true`.
   - Execution reuses **the exact same handler** of the original command with actor `luca`, re-running all real-time checks: current position/order state, Halt checks, and above all the **sovereign Risk Gate** verification.
   - If market conditions or state have changed, the action fails with a clear reason and the outcome is commented by the Bridge in the conversation.

6. **Deterministic and updated briefing**:
   - Endpoint `GET /v1/read/briefing?since=` that deterministically collects the 10 event categories and updates from `since` (default: last `mark_briefing_seen` read, otherwise 24h): `trade`, `order_pending`, `proposal_pending`, `proposal_decided`, `alert`, `halt`, `resume`, `dossier`, `agent_error`, `risk_limits`.
   - `summary_text` synthesis written by the Bridge, stored in SQLite cache (`briefing_state`) and invalidated by new events.

7. **Conversation lifecycle and titling**:
   - `bridge_say` without ID creates a new thread with a provisional title derived from the first words; on completion of the first turn, the Bridge automatically synthesizes a short, crisp title correlated with the ticker or topic covered.
   - Backward pagination with `before` and full-text search `q` on title and message body.


## Consequences

- **Absolute financial security**: no command that moves capital or modifies risk limits can be executed without Luca's explicit and deliberate action in the UI.
- **Logical consistency and zero duplicate code**: validation and execution go through the same Runtime handlers used by CLI and UI.
- **Complete SSE observability**: live event flow enriched with `bridge.conversation`, `bridge.message`, `bridge.status`, `bridge.action`, `briefing.updated`, plus `tool.started` and `tool.finished` for all agents.
