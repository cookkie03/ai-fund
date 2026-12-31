/** One SQLite connection: queries, transactions and the lock that allows a single writer process. */
import { chmodSync, closeSync, openSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { logger } from "../log.ts";

const log = logger("storage.database");

export type Row = Record<string, any>;
export type Param = string | number | bigint | boolean | null | undefined | Uint8Array;

export class Database {
  readonly path: string;
  readonly #sqlite: DatabaseSync;
  #depth = 0;
  #afterCommit: (() => void)[] = [];

  /** Opens `path` (or `:memory:`), creating it readable by its owner only. */
  constructor(path: string, options: { readOnly?: boolean } = {}) {
    this.path = path;
    if (path !== ":memory:" && !options.readOnly) {
      closeSync(openSync(path, "a", 0o600));
      chmodSync(path, 0o600);
    }
    this.#sqlite = new DatabaseSync(path, { readOnly: options.readOnly ?? false, timeout: 5000 });
    this.#sqlite.exec("PRAGMA foreign_keys = ON");
  }

  /** All rows of a query. */
  all<T = Row>(sql: string, ...params: Param[]): T[] {
    return this.#sqlite.prepare(sql).all(...params.map(toSql)).map((row) => ({ ...row }) as T);
  }

  /** The first row, or `undefined` when there is none. */
  get<T = Row>(sql: string, ...params: Param[]): T | undefined {
    const row = this.#sqlite.prepare(sql).get(...params.map(toSql));
    return row && ({ ...row } as T);
  }

  /** Runs one INSERT, UPDATE or DELETE. `changes` says whether a compare-and-set won. */
  run(sql: string, ...params: Param[]): { changes: number; id: number } {
    const result = this.#sqlite.prepare(sql).run(...params.map(toSql));
    return { changes: Number(result.changes), id: Number(result.lastInsertRowid) };
  }

  /** Runs statements without parameters or results (schema, pragmas). */
  exec(sql: string): void {
    this.#sqlite.exec(sql);
  }

  /**
   * Runs `work` in one transaction: all of it is saved, or nothing. A nested call joins the outer one.
   * `work` is synchronous on purpose: a transaction must never stay open during a network call.
   */
  transaction<T>(work: () => T): T {
    const outer = this.#depth === 0;
    if (outer) this.#sqlite.exec("BEGIN IMMEDIATE");
    this.#depth += 1;
    let result: T;
    try {
      result = work();
      if (result instanceof Promise) {
        result.catch(() => undefined); // the error below is the one to report
        throw new Error("A transaction cannot wait for async work");
      }
      if (outer) this.#sqlite.exec("COMMIT");
    } catch (error) {
      if (outer) {
        this.#afterCommit = [];
        if (this.#sqlite.isTransaction) this.#sqlite.exec("ROLLBACK");
      }
      throw error;
    } finally {
      this.#depth -= 1;
    }
    if (outer) this.#runAfterCommit();
    return result;
  }

  /** Runs `callback` once the current transaction is saved, or now when there is none. */
  afterCommit(callback: () => void): void {
    this.#afterCommit.push(callback);
    if (this.#depth === 0) this.#runAfterCommit();
  }

  /** Runs the callbacks waiting for the commit; a failing one is only logged. */
  #runAfterCommit(): void {
    const callbacks = this.#afterCommit;
    this.#afterCommit = [];
    for (const callback of callbacks) {
      try {
        callback();
      } catch (error) {
        log.error("A callback failed after the commit", error); // the data is saved: the caller succeeded
      }
    }
  }

  /** Closes the database. */
  close(): void {
    this.#sqlite.close();
  }
}

/** The value in a form SQLite accepts. */
function toSql(value: Param): SQLInputValue {
  if (value === undefined) return null;
  return typeof value === "boolean" ? Number(value) : value;
}

/**
 * Takes the single-writer lock of `dbPath` and returns the function that releases it.
 * The lock is an exclusive SQLite transaction on `<name>.db.lock`: the system drops it if the process dies.
 */
export function lockDatabase(dbPath: string): () => void {
  if (dbPath === ":memory:") return () => undefined;
  const lock = new DatabaseSync(dbPath.replace(/\.[^./]*$/, "") + ".db.lock", { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    throw new Error(`Another Runtime process is already running on database: ${dbPath}`, { cause: error });
  }
  return () => lock.close();
}
