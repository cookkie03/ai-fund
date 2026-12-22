# Installation options

Status: study for #12, 2026-12-22. Nothing here is implemented except Docker Compose and the development command. Building an installer is a separate decision for Luca.

## What AI Fund needs from an installation

The engine is Python with heavy packages (OpenBB, LangGraph), a Node program for the agents (Pi) and a compiled frontend. It must stay on for days, restart after a reboot, never run twice on the same data, and be easy to update and restore.

## What OmniRoute does

From its [README](https://github.com/diegosouzapw/OmniRoute) (v3.8.55), read and not installed:

- One command installs it, `npm install -g omniroute`, and one starts it, `omniroute`. npm puts the command on the PATH. It works because OmniRoute itself is a Node program.
- A guided `omniroute setup`, and `omniroute doctor` to check configuration, database, ports and Node.
- Docker, a tray icon and Podman with systemd are alternatives for always-on use.
- Everything is then configured in the browser.

The ideas worth copying are the last two: a check command and browser setup. The second already exists here.

## Comparison

| Option | Prerequisites and platforms | Always on | Update and go back | Main problem |
|---|---|---|---|---|
| **Docker Compose** (exists) | Docker; Linux, macOS, Windows with WSL | Yes, restarts by itself | `git pull` and rebuild; old version plus backup | Docker to install, image over 2 GB, long first build |
| Published Docker image | As above, without Git or build | Yes | Change the version number | A release has to publish images for each processor type |
| `uv tool install` from Git | uv, Node; Linux and macOS | No: needs systemd or launchd | `uv tool upgrade`; database backup by hand | Frontend and Pi are not in the Python package today |
| npm global | Node, Python and uv | No | npm | npm would only download a Python program: two package managers for nothing |
| Script (`curl … \| sh`) | A shell | Only if it installs a service | To be written and maintained | Runs downloaded code with the user's rights; one more thing to test on every system |

Windows without WSL does not work with the options outside Docker: the engine uses Unix file locks (`fcntl`).

## Recommendation

1. **Keep Docker Compose as the only installation.** It already covers the needs above, and [deployment.md](../deployment.md) describes it.
2. **Next step, if installation becomes a problem for other people: publish the image from the release workflow.** It removes Git and the long build without a new installer.
3. **Do not build an npm package or a script now.**

## How it could look (proposal, these commands do not exist)

With a published image, installation needs only one downloaded `compose.yaml`:

```bash
docker compose up -d --wait        # install or start
docker compose pull && docker compose up -d --wait   # update
```

A check command, useful with any option:

```bash
ai-fund doctor     # port free, data directory writable, databases readable, disk space, accounts complete
```

For each option:

- **Data and keys** stay in one data directory outside the program, so removing or updating the program never touches them. Keys are entered only in the browser, never as command arguments, which end up in the shell history.
- **A failed installation** must leave the previous version running. With images this is automatic: the new one is started only after the download is complete.
- **PATH and services** are not changed by Docker Compose.

## Decision for Luca

Is it enough to keep Compose (recommended), or should the release also publish the image? The second makes AI Fund easier to try, but every release then becomes something other people install and expect to work.
