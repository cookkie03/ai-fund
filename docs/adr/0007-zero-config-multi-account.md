# ADR 0007: Zero configuration, setup from the browser and multiple accounts in one process

Status: accepted by Luca on 2026-12-06. Partially replaces [ADR 0003](0003-single-writer-event-driven-runtime.md) (one Runtime per account) and [ADR 0006](0006-versioned-configuration.md) (secrets in file, `office.toml` as default).

## Context

Today, to start the product you need to write a `.env` (broker and LLM keys, account URL, API token, port) and sometimes `config/office.toml`. Without the broker keys the engine does not start. An additional account requires another container with another `.env`. The cockpit allows changing some settings and saving keys, but configuration remains scattered across four levels.

Luca wants a frontend-centered product: run a command, open the browser, configure everything from there.

## Decision

1. **One container, one command.** The engine also serves the compiled frontend. nginx, the `cockpit` container and `TRADING_AGENT_API_TOKEN` disappear. The only state is the data volume:
   ```bash
   docker run -d -p 3000:8765 -v ai-fund:/data ai-fund
   ```
2. **No configuration file.** `.env`, `.env.example` and `config/office.toml` are deleted. Factory defaults live in code (`OfficeSettings`), everything else in the DB.
3. **Guided first launch.** If no user exists yet in the volume, the engine starts in setup mode and the browser shows the wizard: password creation, then the first account.
4. **Password access.** Login from the browser with session cookie. The DB stores only the password hash. **Recovery:** anyone with access to the machine creates an empty `reset-password` file in the volume and restarts; the cockpit asks for a new password and the file is removed. The CLI inside the container uses an internal token generated at first launch and saved in the volume, never shown to the user.
5. **Account.** An account has a name and is defined by the broker: type (today Alpaca), URL and keys. Each account then has its own LLM endpoints (one or more, with name, URL and key), its own data vendor credentials when needed, its own settings, its own prompts and its own risk limits, which start from defaults and are managed by whoever uses the account.
6. **Multiple accounts in one process, one DB per account.** A control DB (`/data/control.db`: user, accounts, connections) and a SQLite file per account (`/data/accounts/<id>/office.db`) with the current schema unchanged. A supervisor keeps one Runtime per account: the risk isolation wanted by ADR 0003 remains, without containers and extra ports. APIs become `/v1/accounts/{id}/…`. SQLite remains: one process writes, no extra service, backup as file copy. PostgreSQL returns to discussion only with multiple processes or multiple machines.
7. **Encrypted secrets in the control DB.** Broker, LLM and vendor keys are encrypted with a key generated at first launch and saved in the volume (`/data/master.key`, 0600), excluded from DB backups. Keys are write-only from the cockpit: only the last 4 digits are visible.
8. **Change application: «Restart account» button.** Keys, connections and `restart` settings are saved immediately. The cockpit shows what is pending and a button to rebuild only that account (broker, LLM, vendor) without stopping the others. An account with incomplete configuration remains visible but stopped, with an indication of what is missing.
9. **Standard vendor layer.** A `Vendor` interface of ours: each vendor declares the data types it provides, the credentials it needs and how to execute a request. OpenBB is an implementation that brings all its vendors (Yahoo included, without duplicate direct adapters) and all its commands. Alpaca news, RSS and future vendors not present in OpenBB are added the same way. For each account and data type the vendor is chosen from the cockpit.
10. **Migration.** At first launch of the new version, if the current DB exists (`/data/trading-agent.db`), the wizard proposes adopting it as first account. Keys are re-entered from the browser: no import from `.env`.

## Alternatives discarded

- **Token shown in logs at first launch** instead of the password: simpler, but inconvenient and easy to lose.
- **No access** because the cockpit is only on the tailnet: no protection if the port is exposed by mistake.
- **Password readable in a volume file:** convenient, but readable by anyone with the volume or one of its backups.
- **`account_id` across the whole schema in a single DB:** already discarded in ADR 0003. One file per account leaves the schema unchanged and isolates data.
- **PostgreSQL:** one more container and rewriting `storage/office_db.py` (about 2,400 lines of SQL), without benefit with one writing process.
- **Hot application of every change:** Luca prefers deciding when to restart an account.
- **`.env` and `office.toml` kept as factory defaults:** two sources of truth and possible misunderstandings.

## Slice plan

1. Unique container: the engine serves the frontend; Dockerfile multi-stage; remove nginx and token.
2. Control DB, setup, login, reset file, CLI internal token.
3. Accounts and connections: API, encrypted secrets, multi-account supervisor, `/v1/accounts/{id}/…`, «Restart account», adoption of existing DB.
4. Removal of `.env`, `.env.example`, `office.toml` and environment variable reads for configuration.
5. Standard vendor layer, with OpenBB, Alpaca news and RSS as implementations and credentials per account.
6. Frontend: wizard, login, account selector, Connections and vendor pages.
