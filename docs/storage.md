# Storage

Everything the product keeps is SQLite in the data directory: `/data` in the container; `./var` in a local checkout, or `./data` if it already has databases there (`server/src/config/paths.ts`). There is no database server. The database is the single source of truth ([code-standards.md](code-standards.md)).

## Files

| File | Written by | Content |
|---|---|---|
| `control.db` | `storage/auth.ts`, `storage/control.ts` | user and sessions; accounts, encrypted keys (`control-secrets.ts`) and LLM endpoints |
| `master.key` | `storage/secret-crypto.ts` | the key that encrypts the saved keys, made at first use |
| `accounts/<id>/office.db` | `storage/office-db.ts` | one database per account, written only by that account's runtime |
| `secrets.env` | `storage/secrets.ts` | secrets of installations before accounts, read once by the import |
| `backups/auto_<date>/` (or `AI_FUND_BACKUP_DIR`) | `storage/backup-sets.ts`, run by `runtime/backup-loop.ts` | automatic sets of all the files above |
| `backups/` next to each account database | `storage/backup.ts` | copies made by hand, never deleted by the program |

Database files are readable only by their owner. Each has a lock file next to it (`*.db.lock`), so that two programs cannot write the same one.

## Account database

`OfficeDb` opens the file, applies the missing migrations at startup and offers `transaction()`; events saved in a transaction are published only after the commit. Its functions are grouped by subject in `storage/office/`.

- **Migrations** (`storage/migrations.ts`) are append-only: an applied entry is never edited; a change is a new entry.
- **Timestamps** are ISO 8601 UTC with `Z`.
- **Settings, prompts and risk limits** are stored as versions with author, reason and time ([ADR 0006](adr/0006-versioned-configuration.md)).
- **Retention** (`storage/retention.ts`) merges old price bars into longer ones and drops old long texts.
- **Market data** cached by `data/cache.ts` is in per-kind tables of the same database, marked `stale` when old.

## Automatic backups

The program copies everything when it starts and then as the `KEEP` table of `storage/backup-sets.ts` says, also when an account is stopped or halted:

| One copy every | Kept for |
|---|---|
| 6 hours | 2 days |
| day | 2 weeks |
| week | 2 months |
| 30 days | 1 year |

- Each set is as large as all the databases together, and there are about 40 after a year. A copy is refused if it would leave less free space than its own size; the failure appears in the inbox and is tried again after an hour.
- Copies on the same disk as the data do not survive a broken disk: set `AI_FUND_BACKUP_DIR` to another one. In Docker the folder must also be mounted:

  ```yaml
      environment:
        AI_FUND_BACKUP_DIR: /backups
      volumes:
        - /path/on/debian:/backups
  ```

- **A set contains `master.key`: whoever can read it can read the saved keys.** Keep the folder off shared or synced storage unless it is encrypted.
- To keep a set forever, copy it under another name. Only folders named exactly `auto_<date>T<time>Z` are deleted.

The button in the cockpit (`backup_db`) copies only that account's database.

## Restoring a set

A set holds `control.db`, `master.key`, one `<account id>.db` per account and `manifest.json`, which says where each file came from. Restore all of it: the keys in `control.db` open only with their own `master.key`.

1. Stop the program.
2. Copy the whole data directory somewhere else, damaged or not.
3. Save this as `restore.mjs` and run `node restore.mjs <set folder>` (with Docker, see [deployment.md](deployment.md#restore)):

   ```js
   import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
   import { dirname, join } from "node:path";

   const set = process.argv[2];
   const manifest = JSON.parse(readFileSync(join(set, "manifest.json"), "utf8"));
   for (const [name, original] of Object.entries(manifest)) {
     mkdirSync(dirname(original), { recursive: true });
     // Never leave these next to a restored database.
     for (const leftover of ["-wal", "-shm"]) rmSync(original + leftover, { force: true });
     copyFileSync(join(set, name), original);
     console.log("restored", original);
   }
   ```

4. Start the program. It applies newer migrations, then realigns orders with the broker.

To restore one account from a copy made by hand: steps 1 and 2, delete that account's `-wal` and `-shm` files, and copy `backup_<date>.db` over its database.

## Limits

SQLite fits one computer with one writer per database. Measurements and what would justify something else: [research/sqlite-or-postgresql.md](research/sqlite-or-postgresql.md).
