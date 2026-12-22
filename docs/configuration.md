# Configuration

Everything about an account is entered in the cockpit, **Settings → Accounts**, and saved in the data directory. No file has to be edited to start.

## What lives where

| What | Where | How to change it |
|---|---|---|
| Accounts, broker URL, LLM endpoints | `control.db` in the data directory | Settings → Accounts |
| Broker, LLM and vendor keys | `control.db`, encrypted with the key in `master.key` | Settings → Accounts |
| Settings, prompts, risk limits | the database of each account | Settings, Agents and Portfolio pages |
| Factory defaults | `config/office.toml` and `config/office_settings.py`, in Git | a commit |
| Address and port of the engine | environment variables below | `.env` or the shell |

The data directory is `/data` in the container and `./var` in a local checkout.

| Variable | Default | Meaning |
|---|---|---|
| `COCKPIT_PUBLIC_PORT` | `3000` | Port on this computer where Docker publishes the cockpit |
| `AI_FUND_API_PORT` | `8765` | Port the engine listens on, from 1 to 65535 (fixed in the container) |
| `AI_FUND_API_HOST` | `127.0.0.1` | Address the engine listens on. Outside Docker keep the default |
| `AI_FUND_DATA_DIR` | see above | Where databases and keys are kept |

For the port and the address, a command line option (`ai-fund run --port 9000`) wins over the variable, and the variable wins over the default. Broker and LLM variables are read once, only to import an installation from before the cockpit had accounts; after that the database is the only source.

## What is checked

- URLs must start with `http://` or `https://` and cannot contain a user or a password.
- Keys cannot contain line breaks or tabs, a common copy and paste mistake.
- Keys are write-only: the cockpit and the API show only the last 4 characters.
- **Test broker** reads the account, **Test** on an LLM endpoint lists its models. Neither places an order or generates text. The vendor test only checks that a key is saved.

An LLM endpoint can be any service with an OpenAI-compatible API. The automated tests use a fake endpoint, so compatibility of a specific provider is expected, not verified: use **Test** and then run one analysis cycle.

## Replace a key

1. Create the new key in the website of the broker, LLM provider or vendor. Keep the old one active.
2. In **Settings → Accounts**, edit the account and paste the new key.
3. A new LLM key restarts a running account by itself. For the other keys press **Restart to apply**: until then the account uses the old key.
4. Press **Test**, then revoke the old key in the provider's website.

`master.key` has no automatic rotation. If you think it was copied, replace every broker, LLM and vendor key as above: the copied file then opens nothing useful. If you lose it, the saved keys cannot be read and have to be entered again.
