/** The event log of an account: every change is a row of `events`, then a message to who is listening. */
import { systemClock, toIso, type Clock } from "../clock.ts";
import { logger } from "../log.ts";
import type { NewEvent, OfficeDb } from "../storage/office-db.ts";

const log = logger("runtime.events");

export type Event = {
  id: number;
  ts: string;
  type: string;
  actor: string;
  subject: string | null;
  command_id: string | null;
  payload: Record<string, unknown>;
};
export type EventListener = (event: Event) => void;

export type RuntimeEventLog = {
  /** Writes an event; the listeners hear it only after the transaction around it is saved. */
  append(event: NewEvent): Event;
  /** Events after `afterId`, oldest first. */
  since(afterId: number, limit?: number): Event[];
  /** Calls `listener` for every new event; returns the function that stops it. */
  listen(listener: EventListener): () => void;
};

/** Opens the event log of `db`. */
export function createEventLog(db: OfficeDb, clock: Clock = systemClock): RuntimeEventLog {
  const listeners = new Set<EventListener>();

  /** Gives the event to every listener; one that fails does not stop the others. */
  function publish(event: Event): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        // One broken listener must not stop the others, nor the work that wrote the event.
        log.error(`A listener failed on event ${event.id} (${event.type})`, error);
      }
    }
  }

  return {
    /** Saves an event and tells the listeners once the database commit is done. */
    append({ type, subject, payload, actor, commandId = null }) {
      const isObject = payload !== null && typeof payload === "object" && !Array.isArray(payload);
      const text = JSON.stringify(isObject ? payload : { data: payload ?? null });
      const ts = toIso(clock());
      const { id } = db.run(
        "INSERT INTO events (ts, type, actor, subject, command_id, payload) VALUES (?, ?, ?, ?, ?, ?)",
        ts, type, actor, subject, commandId, text,
      );
      // Listeners get what was stored: Decimal and Date values are already text.
      const event: Event = { id, ts, type, actor, subject, command_id: commandId, payload: JSON.parse(text) };
      db.afterCommit(() => publish(event));
      return event;
    },

    /** The saved events that come after this id, oldest first. */
    since(afterId, limit = -1) {
      const rows = db.all<Omit<Event, "payload"> & { payload: string }>(
        "SELECT id, ts, type, actor, subject, command_id, payload FROM events WHERE id > ? ORDER BY id ASC LIMIT ?",
        afterId, limit,
      );
      return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
    },

    /** Calls `listener` on each new event; returns the function that stops it. */
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
