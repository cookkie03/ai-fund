# ADR 0009: AI Fund names for the CLI and the environment

Status: accepted by Luca on 2026-12-12 (repository cleanup, issue #61). Amended on 2026-12-21: the fallback of point 2 and the reserved old prefix of point 3 are removed.

## Amendment 2026-12-21: the old environment names are no longer read

Luca confirmed in the code audit that no other installation depends on the old names. `config.env.env_value` reads only `AI_FUND_*`; a `TRADING_AGENT_*` variable is ignored without a warning. The `trading-agent` command alias stays for now.

**Migration.** Before starting the new version, rename the variables in `.env` and in any service file:

```bash
sed -i 's/^TRADING_AGENT_/AI_FUND_/' .env
```

What happens if it is skipped: `TRADING_AGENT_DB` and `TRADING_AGENT_DATA_DIR` no longer point to the existing data, so a run outside Docker starts on a new empty database (the old file is not touched). `compose.yaml` and `compose.engine.yaml` already set the new names; with `compose.engine.yaml`, `TRADING_AGENT_ACCOUNT_LABEL` falls back to `default`.

The sections below are the original decision.

## Context

The product is AI Fund, but the CLI command was `trading-agent` and the environment variables were `TRADING_AGENT_*`. Luca asked for the old name to disappear. Existing installations and their `.env` files use the old names.

## Decision

1. **New names**: the CLI command is `ai-fund`; the variables are `AI_FUND_RUNTIME_URL`, `AI_FUND_API_TOKEN`, `AI_FUND_API_HOST`, `AI_FUND_API_PORT`, `AI_FUND_ACCOUNT_LABEL`, `AI_FUND_DATA_DIR`, `AI_FUND_DB`, `AI_FUND_SECRETS_PATH`. They are defined only in `config/env.py`.
2. **Old names keep working**: `config.env.env_value` reads the new name first; when only the `TRADING_AGENT_*` name is set it uses it and logs a deprecation warning once per name. `trading-agent` stays as a script alias of `ai-fund`.
3. **Both prefixes are reserved** for account custom keys, and both are stripped from the process environment before an account's own values are applied.

## Consequences

- Compose and the image command use the new names (approved by Luca); old `.env` files keep working, and a warning names each variable to rename.
- Removing the fallback and the alias is a breaking change for a later major release.
- Out of scope here: the `trading-agent.db` file name and the `trading-agent-data` volume (ADR on local data, B13), and `config/settings.py` aliases (kept by decision). The cockpit's Accounts page reserves both prefixes too (approved by Luca).
