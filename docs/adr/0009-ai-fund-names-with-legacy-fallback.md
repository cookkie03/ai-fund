# ADR 0009: AI Fund names for the CLI and the environment, old names as a deprecated fallback

Status: accepted by Luca on 2026-12-12 (repository cleanup, issue #61).

## Context

The product is AI Fund, but the CLI command was `trading-agent` and the environment variables were `TRADING_AGENT_*`. Luca asked for the old name to disappear. Existing installations, the compose files and the image command (`Dockerfile.engine`) still use the old names, and those files are out of scope for the cleanup.

## Decision

1. **New names**: the CLI command is `ai-fund`; the variables are `AI_FUND_RUNTIME_URL`, `AI_FUND_API_TOKEN`, `AI_FUND_API_HOST`, `AI_FUND_API_PORT`, `AI_FUND_ACCOUNT_LABEL`, `AI_FUND_DATA_DIR`, `AI_FUND_DB`, `AI_FUND_SECRETS_PATH`. They are defined only in `config/env.py`.
2. **Old names keep working**: `config.env.env_value` reads the new name first; when only the `TRADING_AGENT_*` name is set it uses it and logs a deprecation warning once per name. `trading-agent` stays as a script alias of `ai-fund`.
3. **Both prefixes are reserved** for account custom keys, and both are stripped from the process environment before an account's own values are applied.

## Consequences

- No manual migration: compose, the image and old `.env` files keep working, and a warning names each variable to rename.
- Removing the fallback and the alias is a breaking change for a later major release, after compose and the image command use the new names.
- Out of scope here: the `trading-agent.db` file name and the `trading-agent-data` volume (ADR on local data, B13), `config/settings.py` aliases (kept by decision), and the frontend list of reserved prefixes (UI change pending approval).
