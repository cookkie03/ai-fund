# AI Fund

## Language: English only

The repository is 100% English: code, identifiers, comments, docstrings, log and error messages, UI strings, agent prompts, tests, documentation, commit messages and PR descriptions. No Italian words or sentences anywhere. The only exception is the internal wiki under `wiki/`, which stays in Italian. Translate any Italian text you touch.

## Wiki first for every task

For every request related to this project, before proposing solutions, designing, modifying code, configuring services or running operations, consult the wiki in `wiki/`, inside this repository.

1. Read `wiki/_meta/hot-cache.md` and `wiki/overview.md` to recover rules and context.
2. Use `wiki/_meta/index.md` and a targeted search to find and read the pages relevant to the request. For development and architecture also consult `wiki/artifacts/piano-operativo-trading-agent.md`, `wiki/system/foundation/codebase-architecture.md`, `wiki/system/foundation/decision-log.md` and `wiki/artifacts/project-board.md`.
3. Record relevant decisions and progress in the wiki, following its taxonomy and board, log and hot-cache rules.
4. Update the wiki as each decision is made (also during design interviews such as `grill-with-docs`), not at the end of the session: topic page, `decision-log`, board, log and hot-cache. Commit and push the wiki together with the work.

The code lives in this repository; documentation, decisions and shared backlog live in the wiki under `wiki/`. If the wiki is not accessible, make the gap explicit before proceeding with activities that depend on its requirements.

## Simple TypeScript, little code

Luca is learning to program and reads this code file by file. Everything outside `frontend/` is written in TypeScript that a beginner can follow, with the smallest change that fully solves the task (the [Ponytail](https://github.com/DietrichGebert/ponytail) skill, when installed, says the same at length).

- Before writing, take the first option that works: do not build it, reuse what is in the repository, use the standard library, use an installed dependency, write the minimum new code.
- Prefer plain functions, clear names and early returns. Avoid metaprogramming, dense one-liners, deep inheritance and layers with a single user.
- Do not add options, wrappers or "for later" code nobody asked for. Deleting code is better than adding it.
- Give every function, private ones included, a one-line `/** ... */` comment above it that says what it does; add a short example when the input is not obvious. Only unnamed callbacks passed inline go without. Inside a function, comment the why, not the what. `server/test/code-standards.test.ts` checks this for `server/`.
- Never cut to save lines: validation of external input, error handling on trading and data paths, security, and one test for each new piece of logic.

## Code standards

Before writing or reviewing code (server or frontend), read `docs/code-standards.md`: every open state has a single owner and is closed even after a crash or restart, the DB is the single source of truth, no silent `catch`, everything outside `wiki/` is in English; the checklist at the end applies to every PR.

Place code by `docs/architecture.md`: flat domain folders in `server/src`, imports in one direction, no `utils`/`helpers`/`common` modules, a one-line `/** ... */` comment on each module, files under about 400 lines (exceptions listed there). Environment names and defaults go in `server/src/config/` ([ADR 0008](docs/adr/0008-module-layout-and-direction.md)).

Conventions:

- Node runs the `.ts` files directly: import with the `.ts` extension, `import type` for types, no enums, namespaces or parameter properties (unions of strings instead of enums).
- A module exports plain functions whose first argument is what they work on (`db`, `flow`). Database rows, stored JSON, tool arguments and API JSON keep their `snake_case` keys; TypeScript names are `camelCase`, types `PascalCase`.
- Read the environment through `envValue` of `server/src/config/env.ts`: the program's own names are `AI_FUND_*` ([ADR 0009](docs/adr/0009-ai-fund-names-with-legacy-fallback.md)). Local data lives in `./var` (`server/src/config/paths.ts`).
- Trading paths fail closed: an unreadable input is never read as "no data", "no risk" or "order not found"; change the broker first, then record.
- Defect fixes start from a failing test; refactors keep behavior and keep tests green. Tests are `node:test`, offline, run with `npm test` and `npm run typecheck` in `server/`.

## Matt Pocock skills

For project work, use the relevant Matt Pocock skills when available: `codebase-design` for interfaces and modules, `domain-modeling` for concepts and terminology, `tdd` for implementation and tests, `code-review` for reviews, `writing-for-agents` for agent instructions. Read the skill before applying it.

## Consultation and documentation during development

When working with sub-agents, assign a dedicated consultant the wiki questions: their answers must derive exclusively from the local wiki and indicate pages and passages. Use their context for the code work; keep external research on provider documentation separate. In subsequent sessions recreate the consultant if the previous one is not available.

At every significant change, update together with the code the documents concerned: README for startup/status, `docs/architecture.md` for structure and dependencies, technical research for service constraints, the wiki for requirements/decisions/board/log/hot-cache. Distinguish proposals, implementations and verifications performed. Use a dedicated documentation sub-agent when available; maintenance instructions are in `docs/documentation.md`.

## GitHub alignment — every task

This applies to **any** task, including documentation-only ones, on the single repository `ai-fund`, which also contains the wiki in `wiki/`.

1. At the start: `git fetch` and `git pull --rebase` on the current branch.
2. At the end: commit the task changes, run `git pull --rebase` again and push. Never commit excluded files (local DBs, `.env`, `.serena/`, `graphify-out/`, `nohup.out`).
3. The task is done only when `git status -sb` shows the branch with neither `ahead` nor `behind`.

If you find local changes that are not yours, do not discard them: save them on a branch `backup/<machine>-<date>`, push it and report it to Luca.

## GitHub: issue → branch → PR → check → merge

1. **Issue.** Reuse the GitHub Issue for the task or open one with expected result and acceptance criteria. GitHub Issues is the operational tracker; the wiki keeps decisions and context.
2. **Branch.** Start from `origin/main` up to date. For the cockpit: **one branch for each page**, `<page>-frontend` (e.g. `settings-frontend`), containing backend and frontend of the page; frontend and backend sessions work in their own worktrees and converge on that branch. For work outside pages: `<type>/<number>-<slug>` (e.g. `fix/42-cockpit`). Resume the branch already associated if one exists.
3. **PR.** Run the relevant local checks (tests, typecheck, build, browser verification for pages), push the branch and open the PR toward `main` with `Closes #<number>`, summary and checks. Indicate the highest release impact of the changes: `none`, `patch`, `minor` or `major`.
4. **Check.** Check GitHub Actions: backend offline tests and frontend build must be green before marking the PR as ready. If they fail, fix or report the blocker.
5. **Merge.** This is performed manually by Luca, or by the agent when Luca explicitly asks for that PR. The agent does not enable auto-merge.

## Versions and releases

Use SemVer `vMAJOR.MINOR.PATCH` for the integrated product. Classify by effect on those who use the product or integrate its contracts, not by diff size:

- **`none`** — internal documentation, CI or refactor without observable effects for users of the product.
- **`patch`** — bug fix, security or performance compatible; no new capability.
- **`minor`** — new compatible capability, for example a cockpit view or an additional endpoint.
- **`major`** — breaking of a supported contract, for example API/config incompatibility, mandatory manual migration or removed function. Before `v1.0.0`, deliberate breaks can ship with a `0.x.0` bump (never `0.x.y` as patch): call them `major` in the PR and document the migration. `v1.0.0` is an explicit stabilization decision.

The release bump follows the highest impact since the last stable tag; if all changes are `none`, skip the release. Luca chooses the tag and starts manually **Actions → Release** from `main`. The workflow re-checks the commit and publishes tag and notes, without deploy. For commands, worktree and release procedure, read `docs/git-workflow.md`.
