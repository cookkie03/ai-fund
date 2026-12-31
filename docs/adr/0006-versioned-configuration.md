# ADR 0006: Versioned Configuration, Prompts and Secrets

Note: `office.toml`, the secrets file and the old variable names are superseded by [ADR 0007](0007-zero-config-multi-account.md) and [ADR 0012](0012-one-language-typescript.md).

## Context
The cockpit Configurations page requires versioned office settings, versioned agent prompts, API keys managed write-only outside the repository and the DB with strict (`0600`) permissions, and Runtime health.

## Decision
1. **Versioned settings** (`SettingsStore`): `office.toml` is the default (v0); cockpit changes create versions in `settings_versions` with actor, reason, before and after. `live` changes are read by the engine and scheduler; `restart` changes are saved and flagged as pending.
2. **Versioned prompts** (`PromptStore`): prompts in `prompts/*.md` as default; versions saved in `prompt_versions`. Loading reads the active version at the next cycle.
3. **Write-only secrets** (`SecretsManager`): dedicated file outside repo and DB with `0600` permissions (`secrets.env` next to the DB, therefore in the same Docker volume; overridable with `TRADING_AGENT_SECRETS_PATH`), atomic write. The Runtime overlays them on the environment at startup (`storage.secrets.runtime_env`): a new key takes effect from the next restart. Precedence over `.env` and environment variables. Values never appear in logs, responses or events.
4. **Health and Backup**: complete `runtime_health` endpoint, `backup_db` command for online SQLite backup and rotation.
