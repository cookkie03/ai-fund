# Git and GitHub

`AGENTS.md` defines the operational flow and versioning criteria. This page collects commands and the release procedure.

## Workspace and checks

- Use the current checkout when free; use a separate worktree if Luca asks or to isolate another activity. Do not move or include files foreign to the task.
- At the end of the task, code and wiki must be aligned with `origin`, without `ahead` nor `behind` (procedure in `AGENTS.md`).
- Use Conventional Commits. To verify a PR on GitHub: `gh pr checks --watch`. CI checks are `Backend tests (offline)`, `Frontend build`, `Cockpit in the browser` and `Docker image`.
- To align the wiki, update pages relevant to decisions and procedures. Do not publish credentials, local databases or transcripts.

## Publishing a version

1. After the merge, check tags and PRs since the last release. Apply the criteria of `AGENTS.md` and choose the next stable tag. The Git tag is the integrated product version; `server/package.json` and `frontend/package.json` remain metadata of the individual components.
2. Go to **Actions → Release → Run workflow**, select `main` and enter the tag. The workflow repeats CI on the commit selected by GitHub, verifies that the tag is increasing and creates the GitHub Release with generated notes. Reread the notes and add any migration instructions.
3. Verify in **Releases** that tag, commit and notes are correct. The procedure does not publish packages or images and does not run deploy.

As reference: [OmniRoute](https://github.com/cheaper-inference/OmniRoute) distinguishes release acceptance from package publishing. Here CI is reused and no distribution jobs are added.
