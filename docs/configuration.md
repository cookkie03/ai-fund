# Configuration

Everything about an account is entered in the cockpit and saved in the data directory. No file has to be edited to start, and there is no settings file.

## What lives where

| What | Where | How to change it |
|---|---|---|
| Accounts, broker address, LLM endpoints | `control.db` in the data directory | Settings → Accounts |
| Broker, LLM and vendor keys | `control.db`, encrypted with the key in `master.key` | Settings → Accounts |
| Settings, prompts, risk limits | the database of each account | Settings, Agents and Portfolio pages |
| Factory defaults | `server/src/config/office-settings.ts`, in Git | a commit |
| What must exist before the cockpit opens | environment variables below | `.env` for Docker, or the shell |

The data directory is `/data` in the container and `./var` in a local checkout.

| Variable | Default | Meaning |
|---|---|---|
| `COCKPIT_PUBLIC_PORT` | `3000` | Port on this computer where Docker publishes the cockpit |
| `AI_FUND_API_PORT` | `8765` | Port the program listens on, 1 to 65535 (fixed in the container) |
| `AI_FUND_API_HOST` | `0.0.0.0` | Address the program listens on. Outside Docker set `127.0.0.1` to keep other devices out |
| `AI_FUND_DATA_DIR` | see above | Where databases and keys are kept |
| `AI_FUND_BACKUP_DIR` | `backups/` in the data directory | Where automatic backups go |
| `AI_FUND_API_TOKEN` | a file in the data directory | Token that can do everything ([security.md](security.md#tokens-for-programs)) |
| `AI_FUND_RUNTIME_URL` | `http://127.0.0.1:8765` | Address the command line calls |
| `AI_FUND_DEBUG` | unset | Any value writes debug log lines |

For port and address, a command line option (`run --port 9000`) wins over the variable, and the variable over the default. The program does not read `.env` by itself: Docker Compose passes it on.

An installation from before the cockpit had accounts (a `trading-agent.db` and no account) is imported once: broker and LLM values are read from `ALPACA_*`, `LLM_*` and the old `secrets.env` file. After that the database is the only source.

## What is checked

- Addresses must start with `http://` or `https://` and cannot contain a user or a password.
- Keys cannot contain line breaks or tabs, a common copy and paste mistake.
- Keys are write-only: the cockpit and the API show only the last 4 characters.
- **Test broker** reads the account, **Test** on an LLM endpoint lists its models. Neither places an order or generates text. The vendor test only checks that a key is saved.

An LLM endpoint can be any service with an OpenAI-compatible API. The automated tests use a fake endpoint, so compatibility of a specific provider is expected, not verified: use **Test** and then run one analysis cycle.

The SEC asks who is calling: without the **SEC user agent** setting (Settings → Data) there are no financial statements and no insider trades from the SEC.

## Replace a key

1. Create the new key in the website of the broker, LLM provider or vendor. Keep the old one active.
2. In **Settings → Accounts**, edit the account and paste the new key.
3. A new LLM key restarts a running account by itself. For the other keys press **Restart to apply**: until then the account uses the old key.
4. Press **Test**, then revoke the old key in the provider's website.

`master.key` has no automatic rotation. If you think it was copied, replace every broker, LLM and vendor key as above: the copied file then opens nothing useful. If you lose it, the saved keys cannot be read and have to be entered again.
