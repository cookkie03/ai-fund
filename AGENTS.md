# AI Fund
commenti da me: 
- aggiungiamo ponytaoil skill to implement the code (obbiettivo: vere qualcosa che ci dica di implementare le funzioni con massimizzazione della qualità in rapporto con le righe di codice modificate/aggiunte)

## Language: English only

The repository is 100% English: code, identifiers, comments, docstrings, log and error messages, UI strings, agent prompts, tests, documentation, commit messages and PR descriptions. No Italian words or  anywhere. The only exception is the internal wiki under `wiki/`, which stays in Italian. Translate any Italian text you touch.

## Wiki first for every task

For every request related to this project, before proposing solutions, designing, modifying code, configuring services or running operations, consult the wiki in `wiki/`, inside this repository.

1. Read `wiki/_meta/hot-cache.md` and `wiki/overview.md` to recover rules and context.
2. Use `wiki/_meta/index.md` and a targeted search to find and read the pages relevant to the request. For development and architecture also consult `wiki/artifacts/piano-operativo-trading-agent.md`, `wiki/system/foundation/codebase-architecture.md`, `wiki/system/foundation/decision-log.md` and `wiki/artifacts/project-board.md`.
3. Base your work on the relevant requirements and Luca's current instructions. Report contradictions that affect the request; distinguish consolidated decisions, proposals and historical references. %è davvero utile? lo terresti? io forse no%
4. Verify actual behavior in the repository: the wiki describes specifications and decisions, it does not prove that code, tests or deployments work. Pre-existing code is material to be evaluated against the restart plan; keep what is present until the requested work defines its destination. %è davvero utile? lo terresti? io forse no%
5. Record relevant decisions and progress in the wiki, following its taxonomy and board, log and hot-cache rules.
6. Update the wiki as each decision is made (also during design interviews such as `grill-with-docs`), not at the end of the session: topic page, `decision-log`, board, log and hot-cache. Commit and push the wiki together with the work.

The Python code lives in this repository; documentation, decisions and shared backlog live in the wiki under `wiki/`. If the wiki is not accessible, make the gap explicit before proceeding with activities that depend on its requirements.

## Code standards

Before writing or reviewing code (Python or frontend), read `docs/code-standards.md`: every open state has a single owner and is closed even after a crash or restart, the DB is the single source of truth, no silent `except Exception`, everything outside `wiki/` is in English; the checklist at the end applies to every PR.

Place code by `docs/architecture.md`: flat domain packages, imports in one direction, no `utils`/`helpers`/`common` modules, a one-line docstring per module, files under about 400 lines (exceptions listed there). Environment names and defaults go in `config/` ([ADR 0008](docs/adr/0008-module-layout-and-direction.md)).

Conventions from the repository cleanup (issue #61):

- Large classes are split into mixins that keep the public class; route and tool modules expose `register_<area>_routes` and `add_<group>_tools`.
- Read the environment only through `config.env.env_value`: names are `AI_FUND_*`, the old `TRADING_AGENT_*` are a deprecated fallback ([ADR 0009](docs/adr/0009-ai-fund-names-with-legacy-fallback.md)). Local data lives in `./var` (`config/paths.py`).
- Trading paths fail closed: an unreadable input is never read as "no data", "no risk" or "order not found"; change the broker first, then record. `tests/test_code_standards.py` fails on a silent broad `except`.
- Defect fixes start from a failing test; refactors keep behavior and keep tests green.

## Matt Pocock skills 

For project work, use the relevant Matt Pocock skills when available: `codebase-design` for interfaces and modules, `domain-modeling` for concepts and terminology, `tdd` for implementation and tests, `code-review` for reviews, `writing-for-agents` for agent instructions. Read the skill before applying it.

## Consultation and documentation during development

When working with sub-agents, assign a dedicated consultant the wiki questions: their answers must derive exclusively from the local wiki and indicate pages and passages. Use their context for the code work; keep external research on provider documentation separate. In subsequent sessions recreate the consultant if the previous one is not available.

At every significant change, update together with the code the documents concerned: README for startup/status, `docs/architecture.md` for structure and dependencies, technical research for service constraints, the wiki for requirements/decisions/board/log/hot-cache. Distinguish proposals, implementations and verifications performed. Use a dedicated documentation sub-agent when available; maintenance instructions are in `docs/documentation.md`.

## GitHub alignment — every task %magari possiamo trasformare queste frasi in hooks, cosi risparmiamo in token sia eviando di far fare Allegent l'istruzione sta risparmiando token scritti in questo file. %

This applies to **any** task, including documentation-only ones, on the single repository `ai-fund`, which also contains the wiki in `wiki/`.

1. At the start: `git fetch` and `git pull --rebase` on the current branch. 
2. At the end: commit the task changes, run `git pull --rebase` again and push. Never commit excluded files (local DBs, `.env`, `.serena/`, `graphify-out/`, `nohup.out`).
3. The task is done only when `git status -sb` shows the branch with neither `ahead` nor `behind`.

If you find local changes that are not yours, do not discard them: save them on a branch `backup/<machine>-<date>`, push it and report it to Luca.

## GitHub: issue → branch → PR → check → merge

1. **Issue.** Reuse the GitHub Issue for the task or open one with expected result and acceptance criteria. GitHub Issues is the operational tracker; the wiki keeps decisions and context.
2. **Branch.** Start from `origin/main` up to date. For the cockpit: **one branch for each page**, `<page>-frontend` (e.g. `settings-frontend`), containing backend and frontend of the page; frontend and backend sessions work in their own worktrees and converge on that branch. For work outside pages: `<type>/<number>-<slug>` (e.g. `fix/42-cockpit`). Resume the branch already associated if one exists. Do not work directly on `main`. %È veramente necessario? Non penso. Questa frase la eliminerei. %
3. **PR.** Run the relevant local checks (tests, ruff, typecheck, build, browser verification for pages), push the branch and open the PR toward `main` with `Closes #<number>`, summary and checks. Indicate the highest release impact of the changes: `none`, `patch`, `minor` or `major`.
4. **Check.** Check GitHub Actions: backend offline tests and frontend build must be green before marking the PR as ready. If they fail, fix or report the blocker.
5. **Merge.** This is performed manually by Luca, or by the agent when Luca explicitly asks for that PR. The agent does not enable auto-merge.

## Versions and releases

Use SemVer `vMAJOR.MINOR.PATCH` for the integrated product. Classify by effect on those who use the product or integrate its contracts, not by diff size:

- **`none`** — internal documentation, CI or refactor without observable effects for users of the product.
- **`patch`** — bug fix, security or performance compatible; no new capability.
- **`minor`** — new compatible capability, for example a cockpit view or an additional endpoint.
- **`major`** — breaking of a supported contract, for example API/config incompatibility, mandatory manual migration or removed function. Before `v1.0.0`, deliberate breaks can ship with a `0.x.0` bump (never `0.x.y` as patch): call them `major` in the PR and document the migration. `v1.0.0` is an explicit stabilization decision.

The release bump follows the highest impact since the last stable tag; if all changes are `none`, skip the release. Luca chooses the tag and starts manually **Actions → Release** from `main`. The workflow re-checks the commit and publishes tag and notes, without deploy. For commands, worktree and release procedure, read `docs/git-workflow.md`.
