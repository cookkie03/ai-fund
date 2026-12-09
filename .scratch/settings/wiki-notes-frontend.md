# Settings — notes for the wiki (frontend)

Branch: `claude/configurazioni-frontend-ui-4e88cd`. Page `/configurazioni` (and `/configurazioni/:section[/:agent]`), sections `agenti`, `chiavi`, `mercato`, `dati`, `salute`.

## To record in the wiki

- **Structure**: section index with one status line each + «Elsewhere» group (Risk limits → `/portafoglio?tab=risk`, News, Terminal, Office). On phone the index is the page and each section is a page of its own.
- **Draft settings**: they are edited inline, the bottom bar says «N changes · Review»; the review panel calls `update_settings` with `dry_run: true`, shows accepted/rejected and warnings verbatim, asks for the reason and, for `capital` entries, the confirmation (`confirm: true`). History per section with Restore (`restore_settings`).
- **Prompts**: editor in the Agents section, side-by-side/unified diff, version N+1 with reason, versions with Restore (`restore_prompt`). Applies from the next cycle.
- **Write-only keys**: uncontrolled password field, never pre-filled, cleared before the request responds; `set_secret` does not go through a react-query mutation (the MutationCache would keep the variables); the result is rebuilt field by field. Verified with Playwright: the value does not appear in the DOM, input values, storage, URL, history, console; it leaves only in the body of `POST /v1/commands/set_secret`. The broker keys require explicit confirmation; the ones from the environment cannot be removed from the cockpit.
- **Portfolio deep link**: `?tab=` (`risk`, …) opens the indicated tab; it takes precedence over the remembered tab.
- **SSE** (`lib/runtime/provider.tsx` `keysFor`): `settings.updated` → cfg settings/agents/health; `prompt.updated` → cfg prompt/agents; `secret.updated` → cfg secrets/health; `health.changed` → cfg health/backups. Query keys `["cfg", kind, accountId, …]`.
- **Development fixtures**: `COCKPIT_SETTINGS_FIXTURES=1` (full office) or `=empty` (fresh install) → Vite middleware in `frontend/dev/settings-fixtures.ts`, only `vite serve`; the header shows «Sample data». They do not enter the build (verified on `dist/`).
- **DESIGN.md**: added Settings ledger, Draft bar and review sheet, Prompt editor, Write-only keys, Runtime health.

## Adapters waiting for the backend (exact contract names)

Reads (`features/settings/api.ts`): `/v1/read/settings`, `settings_history`, `agent_configs`, `prompt?agent=`, `prompt_history?agent=`, `secrets`, `runtime_health`, `backups`. As long as they return 404 «Read endpoint not found», the section shows «Not available» with the expected endpoint.

Commands: `update_settings`, `restore_settings`, `update_prompt`, `restore_prompt`, `set_secret`, `clear_secret`, `test_connection`, `backup_db`. A 404 «Command … not found» becomes a message that names the command.

## Open points for the backend

- **`update_prompt` diff in dry run**: the frontend uses `data.diff` only if it is a list `[{op: "eq"|"add"|"del", text}]`; otherwise it computes the diff itself (LCS per line). Proposal: adopt this shape.
- **Text of an old prompt version**: the contract has no read for the text of a past version, so «Restore» shows author, reason and date but not the text preview. `GET /v1/read/prompt?agent=&version=` is needed (or `text` in `prompt_history`).
- **Database restore**: remains manual (Runtime stopped, copy of the backup); the UI says so and does not offer a command.
