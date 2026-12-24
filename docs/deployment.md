# Deployment with Docker Compose

How to install, update and restore AI Fund on a computer that stays on. To work on the code use the development command in the [README](../README.md#development).

One container runs everything: engine, API and cockpit. All the data is in one volume. Run only one engine for each broker account: two would both send orders. Inside one data directory the engine prevents this itself.

## Requirements

- Docker with Compose 2.24 or later (`docker compose version`), and Git.
- About 5 GB of free disk for the image and its build, plus the [backups](storage-verification.md#automatic-backups).
- A free port 3000 on this computer, or another one (see below).
- Outgoing HTTPS to the broker, the LLM provider and the data vendors.

No `.env` and no key is needed to start.

## Install

```bash
git clone https://github.com/cookkie03/ai-fund.git && cd ai-fund
docker compose up -d --build --wait
```

Open <http://127.0.0.1:3000>, choose the password, then add an account in **Settings → Accounts**. Start with a paper account.

For another port write `COCKPIT_PUBLIC_PORT=3001` in a file named `.env` next to `compose.yaml`, then run the same command. For other devices read [Access from other devices](security.md#access-from-other-devices).

### With OmniRoute in Docker on the same computer

Add this line to `.env`, so every `docker compose` command also joins the network of OmniRoute:

```bash
COMPOSE_FILE=compose.yaml:compose.omniroute.yaml
```

The LLM endpoint to enter in the cockpit is `http://omniroute:20128/v1`. The network `omniroute_default` must already exist, so start OmniRoute first. If its containers are not named `omniroute` or its network has another name, change `compose.omniroute.yaml`.

**Update from a version before this page:** the OmniRoute network was part of `compose.yaml`. If you use OmniRoute, add the line above before updating, or the engine will not reach it. `compose.engine.yaml` no longer exists: use `compose.yaml`, which has the same data.

**Update from a version whose engine ran as root:** nothing to do. The engine now runs as the normal user `app` (number 1000). At every start the files in the volume, and in the folder of `AI_FUND_BACKUP_DIR` when set, are first handed over to that user. To go back to the older version no change is needed: root can read them all. If your own user on this computer does not have number 1000, reading the copies in that folder needs `sudo`.

**Update from a version called "Trading Agent":** rename the `TRADING_AGENT_*` variables in `.env` to `AI_FUND_*` and use the command `ai-fund`: the old names no longer work ([ADR 0009](adr/0009-ai-fund-names-with-legacy-fallback.md)). The volume and the database file keep their old names, so the data stays where it is.

## Every day

| To | Run |
|---|---|
| See whether it is healthy | `docker compose ps` |
| Follow the logs (about 50 MB are kept) | `docker compose logs -f engine` |
| Restart | `docker compose restart engine` |
| Stop, keeping the data | `docker compose stop` |
| Use the command line | `docker compose exec -T -u app engine uv run --no-sync ai-fund inbox` |

`healthy` means that the engine answers. The state of each account is in **Settings → Accounts**. The container starts again by itself after a crash or a reboot, unless you stopped it.

**`docker compose down -v` deletes the volume, so all the data.** Without `-v` the data stays.

## Update and go back

Automatic backups are in the same volume. Before an update copy the newest one outside:

```bash
docker compose exec -T engine ls /data/backups            # choose the newest
docker compose cp engine:/data/backups/auto_<date> ./ai-fund-backup
git rev-parse HEAD                                        # note the version you are leaving
git pull && docker compose up -d --build --wait
```

If `AI_FUND_BACKUP_DIR` is set, the copies are already in that folder. The copy contains the keys of your accounts: keep it private.

Databases are updated when the engine starts and are never converted back. To go back, return to the old code, then restore the copy made before the update, as below:

```bash
docker compose stop
git checkout <old version>
docker compose build
```

What happened after the copy is lost from the database, not from the broker: check positions and open orders in the cockpit after the restart.

## Restore

Save the short script of [Restoring a set](storage-verification.md#restoring-a-set) (the lines between `<<'PY'` and `PY`) as `restore.py`, then:

```bash
docker compose stop
docker compose run --rm --no-deps -T --entrypoint "" -v "$PWD/ai-fund-backup:/restore:ro" engine python3 - /restore < restore.py
docker compose up -d --wait
```

This also works on a new computer with an empty volume: password, accounts, keys and history all come back.

## What was tested

On 2026-12-22, in a Linux container with a fake account whose broker and LLM do not exist: installation on an empty volume, password and account from the API, restart of Docker, update from the image of the day before, return to that image, loss of the volume and restore, stop with a cockpit open, connection to a stand-in for OmniRoute. The CI builds the image and starts it on every pull request.

On 2026-12-24, without a network: the engine as a normal user on an empty volume, on a volume written by the version before, and on a copy of a real volume of 248 MB; a backup in each case; the return to the version before.

Not tested: a computer other than Linux x86-64, a real broker, and Tailscale.
