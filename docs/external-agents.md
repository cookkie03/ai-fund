# Command line, for people and external agents

How a person, Claude Code, Codex or a script uses AI Fund from a terminal. The command line calls the program's HTTP API (`server/src/client.ts`) and holds no logic of its own. The program must be running (`npm run dev` or Docker Compose). There is no MCP server.

## Syntax

Run from the root of the repository:

```bash
node server/src/main.ts run [--host H] [--port P]        # start the cockpit and the agents
node server/src/main.ts status                           # state of the account
node server/src/main.ts accounts                         # accounts of the installation
node server/src/main.ts read NAME [filter=value ...]     # read data
node server/src/main.ts command NAME [JSON] --yes        # change something
node server/src/main.ts names                            # names accepted by read and command
node server/src/main.ts --help
```

Options: `--url ADDRESS`, `--account ID` (without it, the first running account), `--timeout SECONDS` (default 30), `--id COMMAND_ID`, `--yes` or `-y`.

With Docker the same commands run in the container:

```bash
docker compose exec -u node engine node src/main.ts read inbox
```

## Examples

```bash
node server/src/main.ts read cycles ticker=AAPL limit=5
node server/src/main.ts --account acc_1 read dossier ticker=AAPL
node server/src/main.ts command add_watchlist '{"ticker":"AAPL"}' --yes
node server/src/main.ts command say '{"agent":"portfolio_manager","chat":"AAPL","text":"Check the valuation"}' --yes
node server/src/main.ts command enqueue_task '{"agent":"portfolio_manager","ticker":"AAPL","reason":"Catalyst review"}' --yes
node server/src/main.ts command approve_order '{"order_id":12,"confirm":true}' --yes
node server/src/main.ts command reject_order '{"order_id":12,"reason":"Too volatile"}' --yes
node server/src/main.ts command halt '{"confirm":true}' --yes
node server/src/main.ts command resume '{"confirm":true}' --yes
```

## Answers and exit codes

The answer is one JSON document on stdout. A failure prints this on stderr and exits with a code:

```json
{"error": {"code": "not_found", "message": "Cycle not found", "reasons": []}}
```

| Exit | `code` | Meaning |
|---|---|---|
| 0 | | Success |
| 1 | `command_refused` | The program refused the change; `reasons` says why (for example the Risk Gate) |
| 1 | `runtime_error` | Unexpected failure |
| 2 | `invalid_input` | Wrong arguments |
| 3 | `runtime_unavailable` | Program not reachable, or account not running |
| 4 | `unauthorized` | Token missing or wrong |
| 5 | `not_found` | The requested item does not exist |
| 6 | `confirmation_required` | `--yes` was missing: nothing happened |
| 7 | `timeout` | No answer in time; a change may have been applied |

A command runs once for each `--id`: after a timeout repeat it with the same id (the error message gives it), and use a new id for every new change.

## Tokens

The address is `--url`, else `AI_FUND_RUNTIME_URL`, else `http://127.0.0.1:8765`. The token is `AI_FUND_API_TOKEN`, else, only for an address on this computer, a file of the data directory: `read-only-token` for every verb except `command`, `internal-token` for `command`. A token file is never sent to another host: for a remote installation set `AI_FUND_API_TOKEN` and use HTTPS. Do not write a token in a file you commit.

For an external agent, set `AI_FUND_API_TOKEN` to the content of `read-only-token`: the API refuses every change made with it (see [security.md](security.md#tokens-for-programs)).

**Limit:** an agent that can read the data directory, or open a terminal on this machine, can also find `internal-token`. The read-only token is a real barrier only for an agent that cannot.

The program writes every command it receives in its event log with its author; reads are not logged.
