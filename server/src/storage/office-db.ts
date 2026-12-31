/** The office database: opening it, and the little state its queries share. The queries are in `office/`. */
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "../log.ts";
import { Database } from "./database.ts";
import { migrate } from "./migrations.ts";

const log = logger("storage.office-db");

/** An event as the office queries publish it. */
export type NewEvent = {
  type: string;
  subject: string | null;
  payload: unknown;
  actor: string;
  commandId?: string | null;
};

/** Where events go; the runtime provides it. It is called inside the transaction that made the change. */
export type EventLog = { append: (event: NewEvent) => unknown };

export class OfficeDb extends Database {
  /** Set by the runtime; without it nothing is published. */
  eventLog?: EventLog;
  /** Called after commit for each Bridge conversation that received an agent's reply. */
  onBridgeRelay?: (conversationId: number) => void;

  /** Size on disk, with the WAL files; 0 when the files cannot be read. */
  sizeBytes(): number {
    if (this.path === ":memory:") {
      const pages = this.get<{ page_count: number }>("PRAGMA page_count")!.page_count;
      return pages * this.get<{ page_size: number }>("PRAGMA page_size")!.page_size;
    }
    try {
      let total = statSync(this.path).size;
      for (const suffix of ["-wal", "-shm"]) {
        total += statSync(this.path + suffix, { throwIfNoEntry: false })?.size ?? 0;
      }
      return total;
    } catch (error) {
      log.warning(`Size of ${this.path} unreadable`, error);
      return 0;
    }
  }

  /** Moves the WAL into the database and empties it; `busy` is 1 when a reader blocked it. */
  checkpointWal(): { busy: number; log_frames: number; checkpointed_frames: number } {
    const row = this.get<{ busy: number; log: number; checkpointed: number }>("PRAGMA wal_checkpoint(TRUNCATE)")!;
    return { busy: row.busy, log_frames: row.log, checkpointed_frames: row.checkpointed };
  }
}

/** Opens (or creates) the office database at `path`, or `:memory:`, and brings its schema up to date. */
export function openOfficeDb(path: string): OfficeDb {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new OfficeDb(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA journal_size_limit = 67108864");
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
