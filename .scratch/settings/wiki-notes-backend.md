# Wiki Notes (Backend): Settings

To record in the wiki (`system/interface/frontend-module.md`, `system/foundation/decision-log.md`, configuration pages):
- `SettingsStore`: versioning of office settings with `office.toml` as default v0, distinction between `live` and `restart` changes, validation against `BOUNDS`.
- `PromptStore`: versioning of the agent prompts with loading at the next cycle and diff computation.
- `SecretsManager`: API keys in an external file with `0600` permissions, never exposed in responses/events/logs, read-only connection test.
- Runtime health and online backup with rotation.
