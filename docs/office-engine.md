# Agent Office Engine — Operating Guide

Operating manual for the autonomous Agent Office engine and CLI.

## 1. Running in Development (uv)

Start the single-writer Runtime process (event-driven scheduler + HTTP/SSE API server):
```bash
uv run ai-fund run
```

Run CLI subcommands directly from another terminal (the CLI operates as a thin client against `http://127.0.0.1:8765` or `--runtime URL`):
```bash
# Verify configuration (local command, does not require Runtime)
uv run ai-fund config check

# Create a manual Scheduled task on a ticker
uv run ai-fund task AAPL --reason "Catalyst review"

# Write directly into an agent's chat (a message to PM triggers a task)
uv run ai-fund say portfolio_manager AAPL "Prioritize valuation check"

# Inspect cycles, chats, state, and watchlist
uv run ai-fund cycles list
uv run ai-fund cycles show 1
uv run ai-fund chat show portfolio_manager AAPL
uv run ai-fund state show AAPL
uv run ai-fund watchlist list
uv run ai-fund watchlist add NVDA --note "AI semiconductor"

# Inspect orders and trades
uv run ai-fund orders list
uv run ai-fund trades list

# Sync portfolio and refresh cache
uv run ai-fund portfolio sync
uv run ai-fund data refresh --force

# Inspect alert inbox
uv run ai-fund inbox
```

Scripts and external agents use the same CLI with `--non-interactive`, or the MCP server: see [external-agents.md](external-agents.md).

## 2. Running in Docker (Production / Home Server)

See [deployment.md](deployment.md): install, logs, update, backup and restore.

## 3. Configuration

See [configuration.md](configuration.md). Accounts and keys are entered in the cockpit; `config/office.toml` holds the factory defaults: agent reasoning effort (`low`, `medium`, `high`), Risk Gate limits, budgets, schedule and retention rules.

Verify configuration validity at any time:
```bash
uv run ai-fund config check
```

## 4. Approval Modes

Chosen per account in **Settings → Accounts**, then applied by restarting the account. The factory default is `approval_mode` in `config/office.toml`:
- `auto`: Accepted orders pass Risk Gate and are automatically submitted to the broker.
- `manual`: Accepted orders queue in `pending` approval status. Approve or reject via CLI:
  ```bash
  # Approve order (re-checks draft hash & Risk Gate)
  uv run ai-fund orders approve <order_id>

  # Reject order (creates Deferral in PM chat)
  uv run ai-fund orders reject <order_id> --reason "Market volatility too high"
  ```

## 5. Emergency Halt & Resume

Stop all trading operations and trigger engine immediately:
```bash
# Halt and cancel open orders
uv run ai-fund halt

# Halt without cancelling existing open bracket orders
uv run ai-fund halt --no-cancel-open

# Resume normal operations
uv run ai-fund resume
```
What the halt does with each order:

- **Buys and manual closes**, also with an uncertain outcome (`submitting`): looked up at the broker and cancelled. The status changes only when the broker confirms; an order that filled first is recorded as filled, and the filled part of a cancelled order stays in the trade.
- **Portfolio Manager sells**: the original target goes back in place; the stop never moves.
- **Stop and target of an open position**: untouched.
- **An order not found, or a broker that does not answer**: the order stays as it is, the Inbox says so once, and every broker sync tries again until the resume, also after a restart.
- **Shares left without a stop** (a cancelled manual close, a buy filled in part): the Inbox shows "Position without a stop" with ticker and quantity. The engine does not place a new stop. The same warning appears outside a halt for any open position without a live stop, once until the number of shares changes. The engine looks for missing stops at most every 5 minutes, and at once after a halt or an order that ended unfilled. Known limit: it looks only at the orders the engine placed, so a stop you set by hand on Alpaca does not count; the warning is not repeated.

All halt/resume actions, commands, and order lifecycle changes are permanently logged in the append-only `events` table and in `inbox`.

## 6. Bridge Agent and Asynchronous Turn Worker

The Runtime hosts the **Bridge Agent** (`agents.bridge`), Luca's conversational peer across the office.

- **Background Execution**: When a message is sent (`bridge_say`), turns run asynchronously inside `runtime.bridge_runner` (ThreadPool worker) to never block the HTTP loop.
- **Turn Serialization**: Turns are strictly serialized per conversation, with subsequent messages queuing into the next turn. `bridge_stop` requests early termination at the next reasoning or tool step.
- **Budgeting**: Step count per turn is bounded (`turn_budget_steps = 10`), and total daily spending is guarded by `daily_budget` in `config/office.toml`. If exhausted, a clear error message is posted.
- **Tool Capabilities**:
  - Full read access across portfolio, orders, trades, dossiers, agent chats, tool logs, annotations, and indicators.
  - Cross-agent messaging via `message_agent`: writes with `[On behalf of Luca]`. If the agent replies, an `agent_relay` message enters the Bridge conversation and triggers an automatic synthesis turn.
  - Immediate execution of non-capital commands (`add_watchlist`, `remove_watchlist`, `add_dossier_note`, `enqueue_task`, `refresh_data`, `upsert_annotation`, `strike_annotation`, `mark_inbox_read`).
  - Strict capital protection via `propose_action`: capital-moving actions (orders, positions, exits, proposals, halt, limits) are saved as `pending` with preview and only executed through `bridge_action_decide` upon user confirmation.
- **Home Briefing**: Deterministic digest of trades, pending orders/proposals, alerts, halt events, dossier versions, and agent errors from `since` (or last `mark_briefing_seen`), accompanied by an LLM synthesis text cached in SQLite.

