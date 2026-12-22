# External agents: CLI and MCP server

How Claude Code, Codex or a script uses AI Fund. Both entry points are thin: they call the Runtime's HTTP API through the same client (`interface/client.py`) and hold no business logic.

- **CLI** (`ai-fund --non-interactive …`): every operation, JSON in the terminal.
- **MCP server** (`ai-fund mcp`): a smaller set of typed tools, read-only by default.

The Runtime must be running (`ai-fund run` or Docker Compose).

## Instance, account and credentials

| Setting | How |
|---|---|
| Instance | `--runtime URL`, or `AI_FUND_RUNTIME_URL`, or `http://127.0.0.1:8765` |
| Account | `--account ID`; list the ids with `ai-fund accounts`. Without it, reads use the first running account |
| Token | `AI_FUND_API_TOKEN`; for an instance on this machine, a file of the data directory: `read-only-token` for the read-only MCP server, `internal-token` for the CLI and `--allow-changes` |

A token file is never sent to another host: for a remote instance set `AI_FUND_API_TOKEN` and use HTTPS. Do not write the token in a file you commit.

The API refuses every change made with the `read-only-token` (see [security.md](security.md)). To make the CLI read-only too, put that token in `AI_FUND_API_TOKEN`.

**Limit:** an agent that can read the data directory, or open a terminal on this machine, can also find `internal-token`. The read-only token is a real barrier only for an agent that cannot.

## CLI

Global options go before the command:

```bash
ai-fund --non-interactive accounts
ai-fund --non-interactive --account acc_1 cycles list --ticker AAPL --limit 5
ai-fund --non-interactive --account acc_1 cycles show 12
ai-fund --non-interactive --account acc_1 dossier show AAPL
ai-fund --non-interactive --account acc_1 --command-id note-42 dossier note AAPL "Check inventory" --yes
```

With `--non-interactive`:

- the output is exactly one JSON document (the same as `--json`), and nothing ever waits for an answer;
- every command that changes something needs `--account` and `--yes`, or it stops before calling the Runtime.

Other options: `--timeout SECONDS` (default 30) and `--command-id ID`. The Runtime runs a command id once: after a timeout repeat the command with the same id, and use a new id for every new change.

`ai-fund --help` lists the commands. `ai-fund schema` prints the exit codes and the JSON Schema of every read; a change prints the `data` object of the command. Lists are newest first: `--limit` (1–500) and, on `cycles`, `tasks`, `orders`, `trades` and `inbox`, `--offset`. `news` pages with `--before`.

A failure prints this object and one of these exit codes:

```json
{"error": {"code": "not_found", "message": "HTTP 404: Cycle not found", "reasons": []}}
```

| Exit | `code` | Meaning |
|---|---|---|
| 0 | | Success |
| 1 | `command_refused` | The Runtime refused the change; `reasons` says why (for example the Risk Gate) |
| 1 | `runtime_error`, `internal_error` | Unexpected failure |
| 2 | `invalid_input`, `account_required` | Wrong arguments, or a change without `--account` |
| 3 | `runtime_unavailable` | Runtime not reachable, or account not running |
| 4 | `unauthorized` | Token missing, wrong or without permission |
| 5 | `not_found` | The requested item does not exist |
| 6 | `confirmation_required` | The change was not confirmed: nothing happened |
| 7 | `timeout` | No answer in time; a change may have been applied |

`config check` is the exception: it always prints `{"ok", "problems"}` and exits 1 when there are problems.

`orders approve --yes` exists in the CLI because it is Luca's own tool. It goes through the Risk Gate like the cockpit button, but an agent with a terminal and the full token can run it.

## MCP server

`ai-fund [--runtime URL] [--account ID] mcp [--allow-changes]` speaks MCP over stdio and serves one account. For a remote instance run it locally with `--runtime https://…`; there is no HTTP transport.

### Read tools (always available)

| Tool | Arguments | Returns |
|---|---|---|
| `get_status` | | Runtime state, halt, broker connection |
| `list_agents` | | Agents and their current work |
| `list_cycles`, `get_cycle` | `ticker`, `status`, `limit`, `offset`; `cycle_id` | Analysis cycles; one with its messages |
| `list_scheduled_tasks` | `status`, `limit`, `offset` | Scheduled tasks |
| `get_chat` | `agent`, `topic`, `limit` | Latest messages of a chat |
| `list_watchlist` | | Followed tickers |
| `list_dossiers`, `get_dossier` | `limit`; `ticker` | Research and investment thesis |
| `list_proposals` | `ticker`, `status`, `limit` | Trade proposals and decisions |
| `get_portfolio`, `get_risk_limits` | | Last snapshot; limits and their usage |
| `list_orders`, `list_trades` | `ticker`, `status` or `open_only`, `limit`, `offset` | Orders; trades with results |
| `list_news`, `get_calendar` | `ticker`, `before`, `limit`; `from_ts`, `to_ts` | News; macro and earnings events |
| `get_briefing` | `since` | Report of what changed. With the full token the Runtime may call its LLM once to write the summary |
| `list_inbox` | `unread_only`, `limit`, `offset` | Alerts and notices |

### Change tools (only with `--allow-changes` and `--account`)

Each one also needs `confirm: true`, which the agent passes only after the user agreed, and accepts a `command_id`.

| Tool | Side effect |
|---|---|
| `add_to_watchlist`, `remove_from_watchlist` | Changes the watchlist |
| `add_dossier_note` | New dossier version with the note |
| `start_analysis` | Schedules a cycle now: it uses LLM budget and can end in an order, through the Risk Gate and the account's approval mode |
| `mark_inbox_read` | Marks one notice as read |

No tool places, approves or changes an order, resumes trading, or touches risk limits, settings, prompts or credentials.

A failed tool returns an MCP error with the text `<code>: <message>` and the codes of the table above; invalid arguments return the validation message. The input and output schema of each tool is in the server's tool list.

### Audit

The Runtime writes every command it receives in its event log with the author: `cli` (a person), `cli-agent` (`--non-interactive`) or `mcp`. The author is declared by the client, so it tells sources apart but does not prove identity. Calls stopped before the Runtime (no confirmation, wrong token) change nothing and are not in the log. Reads are not logged.

### Client setup

Replace `/path/to/ai-fund` with the checkout. Try the server first with `uv run --directory /path/to/ai-fund ai-fund status`.

**Claude Code**

```bash
claude mcp add ai-fund -- uv run --directory /path/to/ai-fund ai-fund --account acc_1 mcp
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.ai-fund]
command = "uv"
args = ["run", "--directory", "/path/to/ai-fund", "ai-fund", "--account", "acc_1", "mcp"]
```

**Any other MCP client**

```json
{
  "mcpServers": {
    "ai-fund": {
      "command": "uv",
      "args": ["run", "--directory", "/path/to/ai-fund", "ai-fund", "--account", "acc_1", "mcp"]
    }
  }
}
```

**Docker Compose:** run the server inside the container, which already has the token. The command becomes `docker compose -f /path/to/ai-fund/compose.yaml exec -T engine uv run --no-sync ai-fund --account acc_1 mcp`.
