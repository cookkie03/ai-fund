# Unification plan

Branch: `unify/main` (from `main` = `db765d6`), published in PR #34. No folder or worktree deleted.

## Merge order

| # | Branch | Conflicts | Verification |
|---|---|---|---|
| 0 | `integrate-pages`, `main-merge`, `cockpit-backend-terminale`, `ticker-agents-frontend` | none: already in `main` | n/a |
| 1 | `shadcn-ui-migration` (PR #33) | 0 | pytest 465, typecheck, build |
| 2 | `configurazioni-frontend` (backend) | 0 | pytest 481 |
| 3 | `notizie-frontend` (backend) | 6, both sides | pytest 496 |
| 4 | `assistente-frontend` (backend) | 9, both sides, manual dev scenario | pytest 515 |
| 5 | `claude/configurazioni-frontend-ui-4e88cd` | 1 (`vite.config.ts`) | typecheck, build |
| 6 | `claude/notizie-frontend-ui-a38556` | 4 | typecheck, build |
| 7 | `claude/assistente-frontend-ui-a54415` | 10, base shadcn + Assistant functions | typecheck, build |

Final state: `pytest` 515 passed, `npm run typecheck` and `npm run build` green.

## Choices to know

- **DB migrations renumbered.** `009` Settings, `010` News, `011` Bridge. The `012` creates Settings tables if an old migration `009` from another branch already occupied the number. Verified on four SQLite snapshots with `PRAGMA integrity_check`, without migrating originals.
- **Frontend shell.** The `Sidebar` shadcn from `main` wins. From the Assistant remain: `/` turns on the Assistant voice (`useHomeActive`) and the Bridge panel is hidden on `/assistente`.
- **Sheet.** `onOpenAutoFocus` (Radix) replaced by `initialFocus={false}` (Base UI).
- **Bridge panel.** `bridge.tsx` takes the Assistant version, which replaces the placeholder.

## Uncommitted work saved

Safety branches, created without touching original worktrees:
`wip/ai-fund-public` (Docker/deploy), `wip/terminale-ui-2026` (alternative frontend), `wip/backend-terminale`, `wip/github-workflow`.
`wip/ai-fund-public` has been integrated; the `terminal-ui-2026` prototype is kept as reference, outside the build. The other safety branches remain separate.

## Switch to main checkout

1. After PR #34 merge, verify that #33 is fully absorbed before closing it. Rename the GitHub repository to `ai-fund`.
2. Prepare a clone of `main` in an adjacent path, without overwriting `/home/luca/ai-fund`. Verify the commit and repeat offline tests, typecheck and build.
3. Copy `raw/` into the new checkout with private permissions, verify contents and integrity against the original and check with `git check-ignore raw/` and `git ls-files -- raw/` that the folder is ignored and not tracked. `.gitignore` does not retroact on the old repository wiki history.
4. Inventory and save changes, local branches, data and worktrees. For worktrees `public` and `shadcn-ui-migration`, keep Git references valid during move (`git worktree move` or `git worktree repair`). Only after verification promote the clone to `/home/luca/ai-fund`. No deletion of originals without specific confirmation.

## Project: local wiki -> GitHub Wiki

Detected state (`/home/luca/trading-agent-wiki`): Obsidian vault with `wiki/` (105 `.md` files, 1.6 MB) and `raw/` (363 files, 383 MB). The repo `cookkie03/trading-agent-wiki` and the code repo are **public**.

### Security rule (blocker)
The GitHub Wiki of a public repo is public. Publish only pages and attachments approved from `wiki/`, after a content and link review. Never publish `raw/`:
- contains personal conversations, video calls, audio WhatsApp (`.opus`, `.m4a`) and daily notes;
- weighs 383 MB (GitHub wikis are not meant for this).

Note: `raw/` is already tracked (298 files) in the public repo `trading-agent-wiki`. It should be evaluated separately whether to remove those files from public history. It is not part of this migration and has not been touched.
Exclude browser state files and any other local authentication data from migration.

### Destination structure
- `Home.md`: from `wiki/overview.md`.
- `_Sidebar.md`: one section per folder (`system`, `strategy`, `prior-art`, `artifacts`, `syntheses`, `_meta`), with a link per page.
- Pages: **flat file names** (GitHub Wiki has no folders). Prefix to avoid collisions, e.g. `system-agents-agents.md`. Duplicate names already exist (e.g. `architecture.md`), so the prefix is mandatory.
- Links: `[[system/foundation/architecture]]` must be rewritten as `[[system-foundation-architecture]]` (with script, old->new path map, broken link report).
- Media: only the few files in `wiki/` that are needed; they go in `images/` in the wiki repo or committed in the code repo and linked. Obsidian frontmatter and canvas/base: not supported, to remove or convert.

### Procedure
1. Script in `scripts/wiki_to_github.py` (read-only on `trading-agent-wiki/wiki`, writes to an empty output folder).
2. After the rename, initialize the Wiki from the UI if necessary. The destination Wiki repository will be `https://github.com/cookkie03/ai-fund.wiki.git`.
3. Dry run: list of broken links and collisions, no push.
4. Wiki push only after Luca's explicit ok.
