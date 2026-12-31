/** Buffers the telemetry of model calls and writes it in batches, so agents never wait for it. */
import { logger } from "../log.ts";
import type { OfficeDb } from "./office-db.ts";
import { logLlmCall, type LlmCall } from "./office/logs.ts";

const log = logger("storage.registry");

export class RegistryWriter {
  readonly #db: OfficeDb;
  readonly #batchSize: number;
  readonly #maxQueueSize: number;
  readonly #timer: NodeJS.Timeout;
  #queue: LlmCall[] = [];
  #dropped = 0;

  /** `flushInterval` is in seconds. */
  constructor(db: OfficeDb, options: { batchSize?: number; flushInterval?: number; maxQueueSize?: number } = {}) {
    this.#db = db;
    this.#batchSize = options.batchSize ?? 50;
    this.#maxQueueSize = options.maxQueueSize ?? 1000;
    this.#timer = setInterval(() => this.flush(), (options.flushInterval ?? 1) * 1000);
    this.#timer.unref();
  }

  /** How many records were thrown away because the queue was full. */
  get droppedCount(): number {
    return this.#dropped;
  }

  /** Queues a record without writing it now; a full queue drops its oldest record. */
  enqueue(record: LlmCall): void {
    this.#queue.push(record);
    if (this.#queue.length > this.#maxQueueSize) {
      this.#queue.shift();
      this.#dropped += 1;
    }
    // Later, not here: the caller may be inside a transaction that rolls back.
    if (this.#queue.length === this.#batchSize) queueMicrotask(() => this.flush());
  }

  /** Writes everything queued in one transaction; on failure the records stay for the next flush. */
  flush(): void {
    if (this.#queue.length === 0) return;
    try {
      this.#db.transaction(() => {
        for (const record of this.#queue) logLlmCall(this.#db, record);
      });
      this.#queue = [];
    } catch (error) {
      log.error(`${this.#queue.length} telemetry records not written, kept for the next flush`, error);
    }
  }

  /** Stops the timer and writes what is left. */
  close(): void {
    clearInterval(this.#timer);
    this.flush();
  }
}
