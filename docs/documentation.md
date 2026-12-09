# Project documentation

Status: operational routine requested by Luca on 2026-10-30. Documentation accompanies every advancement; architectural proposals remain such until agreed.

## Sources and responsibilities

| Where | Responsibility | When to update |
|---|---|---|
| `README.md` | Entry point for repository readers: purpose, actual status, startup and links | When status, setup or reading path changes |
| `docs/architecture.md` | Approved code organization, dependency rules and contract proposals still to be defined | When we agree on or change contracts and structure |
| `docs/research/` | Dated technical research, with links to official sources | When a choice depends on external documentation or relevant facts change |
| Wiki, thematic pages | Shared requirements and decisions with motivations | When Luca decides or new requirements emerge |
| Wiki, board and hot-cache | Activity and context for the next session | After every significant advancement |
| Wiki, log | Append-only register of operations and limits | After every relevant operation |
| `AGENTS.md` | Rules and pointers for agents | When the working procedure changes |

The wiki remains the source of requirements and decisions. Code, executed tests and dated verifications attest actual behavior. Technical documents connect to relevant wiki pages to avoid copies destined to diverge.

## Routine for each step

1. Consult the wiki before work and note relevant requirements. The wiki consultant answers from those sources and flags contradictions; the answer retains references to pages.
2. Identify whether the output is a proposal, an agreed decision, an implementation or a verification. Report this state in the interested document.
3. Update in the same step the documents touched by the change: module contract, usage examples, configuration and tests when they really exist.
4. Record decisions and advancements in the wiki, with owner, detail link, dated evidence and limits. A suite not executed does not become green by virtue of a documented change.
5. Before closing, verify local links, consistency between README and present structure, correctness of documented commands and `git diff --check`. Execute examples when the relative software exists; explicitly indicate those not executed.

The documentation sub-agent prepares and updates repository documents; the main agent verifies alignment with code and wiki and coordinates writes to avoid conflicts.

## Installed documentation skills

- [`find-skills`](../.agents/skills/find-skills/SKILL.md), from [vercel-labs/skills](https://github.com/vercel-labs/skills): skill search. Installed on Luca's request via `npx skills add https://github.com/vercel-labs/skills --skill find-skills --yes --agent codex`.
- [`readme-blueprint-generator`](../.agents/skills/readme-blueprint-generator/SKILL.md), from [github/awesome-copilot](https://github.com/github/awesome-copilot/tree/main/skills/readme-blueprint-generator): builds the README from architecture, structure, workflow and tests. Installed project-local with `npx skills add https://github.com/github/awesome-copilot --skill readme-blueprint-generator --yes --agent codex` and applied to this setup.
- The Matt Pocock skills already present remain available; `writing-for-agents` guides changes to agent instructions, `codebase-design` interfaces and `code-review` change review.

The README skill uses `.github/copilot/` sources as examples; here the actual sources are `AGENTS.md`, `docs/architecture.md` and the adjacent wiki. Project convention prevails: no second copy of documentation is created to imitate those paths. The skill performs no automatic synchronization nor creates a site: maintenance is part of every session's work.

Installations are local in `.agents/skills/` and registered in `skills-lock.json`, without global installations. New skills will be discovered from the app catalog at its update; in this session they have been read and applied directly.
