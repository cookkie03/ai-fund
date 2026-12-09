# Step 0: Census Report (Settings Backend)

Analysis of the existing state for configuration, prompts and API keys:
1. **`office.toml` and settings**: Loaded by `config/office_settings.py` via `tomllib.loads` into a Pydantic model `OfficeSettings`. Risk limits already used the versioned pattern `RiskLimitsStore` with the `risk_limits_versions` table in `storage/office_db.py`. We extended this model with `SettingsStore` and the `settings_versions` table for all settings (agents, schedule, retention, budgets, etc.).
2. **Prompts**: Previously loaded from markdown files in `prompts/*.md` via `prompts/loader.py`. We introduced the `prompt_versions` table in `storage/office_db.py` and updated `prompts/loader.py` so that it reads the active version from the DB with a fallback to the file.
3. **API keys**: Previously read exclusively from environment variables or `.env` via `os.environ` / `load_office_settings`. We implemented `SecretsManager` (`storage/secrets.py`) which manages a protected file (`0600`) in `~/.config/trading-agent/secrets.env` (or a configurable path) with precedence over `.env` and never exposed in plaintext or in logs/events.
